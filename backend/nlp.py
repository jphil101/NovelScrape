import html as html_lib

import litellm
import spacy
from rapidfuzz import process, fuzz
import language_tool_python
from bs4 import BeautifulSoup

# Load small english model for basic NER
try:
    nlp = spacy.load("en_core_web_sm")
except:
    import subprocess
    import sys
    subprocess.run([sys.executable, "-m", "spacy", "download", "en_core_web_sm"])
    nlp = spacy.load("en_core_web_sm")

try:
    # Use the public API to avoid booting a massive local Java Virtual Machine that causes Out of Memory errors on free tiers
    tool = language_tool_python.LanguageToolPublicAPI('en-US')
except Exception as e:
    tool = None

# Used when a request carries no character DB. Must stay empty: any sample names here
# get fuzzy-matched into every novel (e.g. "Alicia" -> "Alice", "John" -> "John Doe").
# Expected shape: {"Primary Name": ["alias", "misspelling", ...]}
character_db = {}

def correct_character_names(text: str, char_db: dict) -> str:
    if not char_db:
        return text
    
    all_known_names = []
    for correct_name, aliases in char_db.items():
        all_known_names.append(correct_name)
        all_known_names.extend(aliases)
        
    doc = nlp(text)
    replacements = []
    for ent in doc.ents:
        if ent.label_ == "PERSON":
            match = process.extractOne(ent.text, all_known_names, scorer=fuzz.ratio)
            if match and match[1] > 85: # threshold
                matched_name = match[0]
                true_name = matched_name
                for c_name, aliases in char_db.items():
                    if matched_name == c_name or matched_name in aliases:
                        true_name = c_name
                        break
                if true_name != ent.text:
                    replacements.append((ent.start_char, ent.end_char, true_name))
                    
    # Apply replacements from back to front
    for start, end, new_name in sorted(replacements, key=lambda x: x[0], reverse=True):
        text = text[:start] + new_name + text[end:]
        
    return text

def grammar_check(text: str) -> str:
    if not tool:
        return text
    try:
        matches = tool.check(text)
        text = language_tool_python.utils.correct(text, matches)
    except Exception:
        pass # Silently fallback to original text on rate limit
    return text

DEFAULT_LLM_MODEL = "openai/gpt-6-luna"

def llm_problem(llm_config: dict = None):
    """Why the LLM cannot be used although it is switched on, or None."""
    if llm_config.get('api_key') or str(llm_config.get('model', '')).startswith('ollama'):  # Ollama runs locally, without a key
        return None
    if llm_config.get('use_pro_key'):
        return "the server has no API key of its own"
    return "no API key is entered in the settings"

def describe_llm_error(e: Exception, model_name: str) -> str:
    kind = type(e).__name__
    if kind in ("AuthenticationError", "PermissionDeniedError"):
        return "the API key was rejected"
    if kind == "NotFoundError":
        return f"the model '{model_name}' was not found"
    if kind == "RateLimitError":
        return "the provider's rate limit or credit is used up"
    if kind in ("Timeout", "APITimeoutError"):
        return "the provider did not answer in time"
    return " ".join(str(e).split())[:200] or kind

def llm_proofread(text: str, api_key: str, model_name: str, base_url: str = None, char_db: dict = None, lore_db: dict = None) -> tuple[str, dict]:
    """Returns the corrected text and new glossary terms. Raises when there is no usable answer."""
    char_str = f"\nCharacter DB (Names/Aliases/Genders): {char_db}" if char_db else ""
    lore_str = f"\nLore/Glossary DB (Strict Translation Terms): {lore_db}" if lore_db else ""

    prompt = f"""Please proofread and fix translation errors, weird phrasing, or inconsistencies in this text.
CRITICAL RULES:
1. DIALOGUE: Use surrounding context. ONLY add quotation marks ("") if the character is unambiguously speaking out loud to someone else. Do NOT add quotes to internal thoughts, narrations, or descriptions.
2. GENDER PARSING: Intelligently guess genders based on context clues. If a character's gender is clear from context or the Character DB, ensure their pronouns (he/she) are consistent and correct.
3. SUBJECT-OBJECT SWITCHES: Fix common MTL errors like switching "I am" to "You are", or weird perspective shifts based on context.
4. UN-TRANSLATED TERMS: If you encounter un-translated foreign terms (e.g., Jeukcheon), use language detection to translate them to be genre-appropriate (e.g., Crimson Heaven). ALWAYS use the Lore/Glossary DB for consistency if the term exists there.{char_str}{lore_str}

OUTPUT FORMAT:
First, output the corrected text exactly as it was formatted, keeping each sentence on a distinct new line.
Then, if you translated ANY new foreign terms that were NOT in the Lore/Glossary DB, append a special block at the very end formatted EXACTLY like this:
[NEW_TERMS]
OriginalTerm1: TranslatedTerm1
OriginalTerm2: TranslatedTerm2
[/NEW_TERMS]

Text:
{text}"""
    
    kwargs = {
        "model": model_name,
        "messages": [{"role": "user", "content": prompt}],
        "api_key": api_key or None,
        "timeout": 120,
    }
    if base_url:
        kwargs["api_base"] = base_url
        
    response = litellm.completion(**kwargs)
    choice = response.choices[0]
    if choice.finish_reason == "length":
        raise ValueError("the answer was cut off; use fewer sentences per chunk")
    result = (choice.message.content or "").strip()
    new_terms = {}
    if "[NEW_TERMS]" in result:  # the closing tag is sometimes missing
        parts = result.split("[NEW_TERMS]")
        result = parts[0].strip()
        terms_part = parts[1].split("[/NEW_TERMS]")[0].strip()
        for line in terms_part.split('\n'):
            if ":" in line:
                k, v = line.split(":", 1)
                new_terms[k.strip()] = v.strip()
    if not result:
        raise ValueError("the model returned an empty answer")
    return result, new_terms

import concurrent.futures

def process_chapter_html(html: str, char_db: dict, enable_grammar: bool = False, llm_config: dict = None, lore_db: dict = None, cancel_event=None):
    soup = BeautifulSoup(html, 'lxml')
    
    # Sanitize HTML (remove scripts and dangerous tags)
    for tag in soup(["script", "style", "iframe", "object", "embed"]):
        tag.decompose()
        
    try:
        sentences_per_chunk = int(llm_config.get('sentences_per_chunk', 5)) if llm_config else 5
    except (ValueError, TypeError):
        sentences_per_chunk = 5
        
    # Extract raw text, cap at 100k characters to prevent CPU/RAM exhaustion
    text_content = soup.get_text(separator=' ')[:100000]
    import re
    # Fast sentence splitting using regex (avoids running expensive spaCy NER on the entire chapter)
    sentences = re.split(r'(?<=[.!?])\s+', text_content)
    all_sentences = [s.strip() for s in sentences if len(s.strip()) > 2]
    
    chunks = []
    for i in range(0, len(all_sentences), sentences_per_chunk):
        chunk_sents = all_sentences[i:i+sentences_per_chunk]
        # Join them with double newlines so the LLM sees them distinctly
        chunks.append("\n\n".join(chunk_sents))
        
    total_chunks = len(chunks)
    
    if total_chunks == 0:
        yield str(soup)
        return
        
    use_llm = bool(llm_config and llm_config.get('enabled'))
    problem = llm_problem(llm_config) if use_llm else None
    if problem:
        use_llm = False
        yield {"warning": f"AI proofreading was skipped: {problem}."}
    llm_errors = []

    def _process_single(i, original_text):
        if cancel_event and cancel_event.is_set():
            return i, original_text, {}
        text = correct_character_names(original_text, char_db)
        new_terms = {}
        if enable_grammar:
            text = grammar_check(text)
        if use_llm:
            model_name = llm_config.get('model') or DEFAULT_LLM_MODEL
            try:
                text, new_terms = llm_proofread(
                    text, 
                    api_key=llm_config.get('api_key'), 
                    model_name=model_name,
                    base_url=llm_config.get('base_url'),
                    char_db=char_db,
                    lore_db=lore_db
                )
            except Exception as e:
                print(f"LLM error, keeping the original text: {e}")
                llm_errors.append(describe_llm_error(e, model_name))
        return i, text, new_terms
        
    results = list(chunks)
    
    # Process chunks
    if enable_grammar or use_llm:
        max_workers = 4 
        yield {"status": f"NLP/LLM processing {total_chunks} chunks in parallel...", "progress": 40}
        
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = []
            for i, chunk_text in enumerate(chunks):
                futures.append(executor.submit(_process_single, i, chunk_text))
                    
            completed = 0
            for future in concurrent.futures.as_completed(futures):
                if cancel_event and cancel_event.is_set():
                    for f in futures:
                        f.cancel()
                    return
                try:
                    idx, text, new_terms = future.result(timeout=180)
                except (concurrent.futures.TimeoutError, Exception) as e:
                    completed += 1
                    yield {"status": f"Chunk timed out, using original text...", "progress": 40 + int((completed/total_chunks)*50)}
                    continue
                results[idx] = text
                if new_terms:
                    yield {"status": f"Found {len(new_terms)} new terms", "new_terms": new_terms, "progress": 40 + int((completed/total_chunks)*50)}
                completed += 1
                yield {"status": f"Processed Chunk ({completed}/{total_chunks})...", "progress": 40 + int((completed/total_chunks)*50)}
    else:
        for i, chunk_text in enumerate(chunks):
            yield {"status": f"Character Correction ({i+1}/{total_chunks})...", "progress": 40 + int((i/total_chunks)*50)}
            results[i] = correct_character_names(chunk_text, char_db)
            
    if llm_errors:
        reason = max(set(llm_errors), key=llm_errors.count)
        yield {"warning": f"AI proofreading failed for {len(llm_errors)} of {total_chunks} parts, which show the original text: {reason}."}

    # Rebuild HTML with distinct lines
    final_html_parts = []
    for chunk in results:
        if not chunk: continue
        for line in chunk.split('\n'):
            line = line.strip()
            if line:
                # line is plain text: escape it, or "<System Alert>" style messages vanish as unknown tags
                final_html_parts.append(f"<p>{html_lib.escape(line, quote=False)}</p>")
                
    yield f"<div class='chapter-content'>{''.join(final_html_parts)}</div>"
