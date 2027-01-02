import { useState, useEffect, useRef } from 'react';
import './App.css';

function useLocalStorage(key, initialValue) {
  const [value, setValue] = useState(() => {
    try {
      const item = window.localStorage.getItem(key);
      return item !== null ? JSON.parse(item) : initialValue;
    } catch (error) {
      return initialValue;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      console.error(error);
    }
  }, [key, value]);

  return [value, setValue];
}

// Suggested model per provider; the model box stays free text
const LLM_PROVIDERS = {
  openai: { name: 'OpenAI', model: 'gpt-6-luna' },
  anthropic: { name: 'Claude (Anthropic)', model: 'claude-opus-5-6' },
  gemini: { name: 'Google Gemini', model: 'gemini-flash-lite-latest' },
  openrouter: { name: 'OpenRouter', model: 'openai/gpt-oss-120b' },
  ollama: { name: 'Ollama', model: '' },
  nvidia_nim: { name: 'NVIDIA NIM', model: 'openai/gpt-oss-120b' }
};

let cachedDB = null;

const openDB = () => {
    if (cachedDB) return Promise.resolve(cachedDB);
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('NexusReaderDB', 1);
        request.onupgradeneeded = (e) => {
            e.target.result.createObjectStore('chapters', { keyPath: 'url' });
        };
        request.onsuccess = () => {
            cachedDB = request.result;
            cachedDB.onclose = () => { cachedDB = null; };
            resolve(cachedDB);
        };
        request.onerror = () => reject(request.error);
    });
};

// Older backends returned these placeholders as if they were chapters, and they got cached.
const isPlaceholder = (data) => /^<p>(Content not found|No text found)\.<\/p>$|<p>(Content not found|No text found)\.<\/p><\/div>$/.test(data?.content_html || '');

const saveChapter = async (url, data) => {
    const db = await openDB();
    const tx = db.transaction('chapters', 'readwrite');
    tx.objectStore('chapters').put({ url, data });
};

const getChapter = async (url) => {
    const db = await openDB();
    return new Promise((resolve) => {
        const tx = db.transaction('chapters', 'readonly');
        const req = tx.objectStore('chapters').get(url);
        req.onsuccess = () => resolve(req.result && !isPlaceholder(req.result.data) ? req.result.data : null);
        req.onerror = () => resolve(null);
    });
};

// The server could not be reached (as opposed to the server answering with an error).
class BackendUnreachableError extends Error {}

// Longest silence we accept from the backend. A single LLM chunk may take up to 120s.
const STREAM_IDLE_MS = 150000;

// POST to /api/scrape and read the event stream. Resolves with the chapter.
// A connection that dies without closing (WiFi/Tailscale drop) would otherwise hang forever.
const streamScrape = async (baseUrl, payload, { signal, onStatus, onNewTerms }) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort);
    let idleTimer;
    const touch = () => { clearTimeout(idleTimer); idleTimer = setTimeout(abort, STREAM_IDLE_MS); };
    const reach = async (promise) => {
        try { return await promise; }
        catch { throw new BackendUnreachableError('Lost connection to the backend.'); }
    };

    try {
        touch();
        const response = await reach(fetch(`${baseUrl}/api/scrape`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal
        }));
        if (!response.ok) throw new Error(`Backend returned an error (HTTP ${response.status}).`);

        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        while (true) {
            const { done, value } = await reach(reader.read());
            if (done) break;
            touch();
            buffer += decoder.decode(value, { stream: true });
            const events = buffer.split('\n\n');
            buffer = events.pop();
            for (const event of events) {
                if (!event.startsWith('data: ')) continue;
                const msg = JSON.parse(event.substring(6));
                if (msg.error) throw new Error(msg.error);
                if (msg.new_terms) onNewTerms?.(msg.new_terms);
                else if (msg.status === 'Done') return msg.result;
                else onStatus?.(msg.status);
            }
        }
        throw new BackendUnreachableError('The backend closed the connection before the chapter was finished.');
    } finally {
        clearTimeout(idleTimer);
        signal?.removeEventListener('abort', abort);
        abort(); // releases the connection
    }
};

function App() {
  const [url, setUrl] = useLocalStorage('nexus_url', 'https://novelbin.com/b/childhood-friend-of-the-zenith#tab-chapters-title');
  const [chapterData, setChapterData] = useState(null);
  const [loadedUrl, setLoadedUrl] = useState(null); // key of the chapter on screen; the URL box may differ
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showSearch, setShowSearch] = useState(true);
  
  // Sidebar & Bulk Scrape State
  const [toc, setToc] = useLocalStorage('nexus_toc', null);
  const [showToc, setShowToc] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [scrapeProgress, setScrapeProgress] = useState({ current: 0, total: 0, active: false });
  const [charDb, setCharDb] = useLocalStorage('nexus_charDB', {});
  const [loreDb, setLoreDb] = useLocalStorage('nexus_loreDB', {});
  
  const prefetchingRef = useRef(null);
  const urlRef = useRef(url);
  const abortFlagRef = useRef(false);

  // Settings State
  const [theme, setTheme] = useLocalStorage('nexus_theme', 'light');
  const [fontSize, setFontSize] = useLocalStorage('nexus_fontSize', 18);
  const [fontFamily, setFontFamily] = useLocalStorage('nexus_fontFamily', 'sans'); // sans, serif, display
  const [enableGrammar, setEnableGrammar] = useLocalStorage('nexus_enableGrammar', false);
  
  // LLM Config State
  const [llmEnabled, setLlmEnabled] = useLocalStorage('nexus_llmEnabled', false);
  const [llmProvider, setLlmProvider] = useLocalStorage('nexus_llmProvider', 'openai');
  const [llmApiKey, setLlmApiKey] = useLocalStorage('nexus_llmApiKey', '');
  const [useProKey, setUseProKey] = useLocalStorage('nexus_useProKey', false);
  const [llmModel, setLlmModel] = useLocalStorage('nexus_llmModel', LLM_PROVIDERS.openai.model);
  const [llmChunkSize, setLlmChunkSize] = useLocalStorage('nexus_llmChunkSize', 30);
  const getDefaultApiUrl = () => {
    if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL;
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      return 'http://localhost:8000';
    }
    return `${window.location.protocol}//${window.location.hostname}:8000`;
  };
  const [apiUrl, setApiUrl] = useLocalStorage('nexus_apiUrl', getDefaultApiUrl());
  
  const [lineHeight, setLineHeight] = useLocalStorage('nexus_lineHeight', 1.6);
  const [bookmarks, setBookmarks] = useLocalStorage('nexus_bookmarks', []);
  const [showBookmarks, setShowBookmarks] = useState(false);
  const [saveAnim, setSaveAnim] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => { urlRef.current = url; }, [url]);

  const [backendOnline, setBackendOnline] = useState(true);
  const checkingHealthRef = useRef(false);
  const fetchFailedRef = useRef(false);
  const fetchChapterRef = useRef(null);

  const failedHealthChecksRef = useRef(0);
  const streamAbortRef = useRef(new AbortController());
  const requestIdRef = useRef(0);
  const inFlightRef = useRef(new Map());
  const failedUrlRef = useRef(null);

  const checkHealth = async () => {
    if (checkingHealthRef.current) return;
    checkingHealthRef.current = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    let online;
    try {
      const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/api/health?t=${Date.now()}`, {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-store'
      });
      online = res.ok;
    } catch {
      online = false;
    } finally {
      clearTimeout(timeoutId);
      checkingHealthRef.current = false;
    }

    setBackendOnline(online);
    if (online) {
      failedHealthChecksRef.current = 0;
      if (fetchFailedRef.current) {
        // Retry the chapter that failed, which is not necessarily the one in the URL box
        fetchFailedRef.current = false;
        fetchChapterRef.current(failedUrlRef.current || urlRef.current);
      }
    } else if (++failedHealthChecksRef.current === 3) {
      // Requests that were in flight when the link dropped never finish by themselves. They keep the
      // browser's few connections to this host busy, so even the health check can't get through.
      streamAbortRef.current.abort();
      streamAbortRef.current = new AbortController();
    }
  };

  useEffect(() => {
    checkHealth();
    const interval = setInterval(checkHealth, 5000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkHealth();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [apiUrl]);

  // Reload Persistence
  useEffect(() => {
    if (url && !chapterData && !loading) {
      fetchChapter(url);
    }
  }, []); // Run only on mount

  // Background Prefetching
  useEffect(() => {
    if (!loading && chapterData?.next_url && !scrapeProgress.active) {
      if (prefetchingRef.current !== chapterData.next_url) {
        prefetchChapter(chapterData.next_url);
      }
    }
  }, [chapterData, loading, scrapeProgress.active]);

  const prefetchChapter = async (targetUrl) => {
    let data = await getChapter(targetUrl);
    if (data) return; // Already cached
    
    prefetchingRef.current = targetUrl;
    try {
        await saveChapter(targetUrl, await requestChapter(targetUrl));
    } catch(e) {
        if (e instanceof BackendUnreachableError) prefetchingRef.current = null; // allow another try once back online
        console.error("Prefetch error:", e);
    }
  };

  // Opening a chapter that is already being prefetched joins that download instead of paying for a second one
  const requestChapter = (targetUrl, onStatus) => {
    const running = inFlightRef.current.get(targetUrl);
    if (running) {
      running.listeners.add(onStatus);
      return running.promise;
    }
    const listeners = new Set([onStatus]);
    const promise = startRequest(targetUrl, (status) => listeners.forEach(fn => fn?.(status)))
      .finally(() => inFlightRef.current.delete(targetUrl));
    inFlightRef.current.set(targetUrl, { promise, listeners });
    return promise;
  };

  const modelName = llmModel.trim() || LLM_PROVIDERS[llmProvider]?.model || '';
  const fullModel = llmProvider === 'openai' && modelName.includes('/') ? modelName : `${llmProvider}/${modelName}`;
  const llmReady = llmEnabled && (llmApiKey || useProKey || llmProvider === 'ollama');

  // Earlier versions stored this model as the default for every provider
  useEffect(() => {
    if (llmModel === 'gpt-3.5-turbo') setLlmModel(LLM_PROVIDERS[llmProvider]?.model ?? '');
  }, []); // Run only on mount

  const startRequest = (targetUrl, onStatus) => streamScrape(apiUrl.replace(/\/+$/, ''), {
    url: targetUrl,
    db: Object.keys(charDb).length > 0 ? charDb : null,
    lore_db: Object.keys(loreDb).length > 0 ? loreDb : null,
    enable_grammar: enableGrammar,
    llm_config: {
      enabled: llmEnabled,
      api_key: llmApiKey,
      model: fullModel,
      sentences_per_chunk: parseInt(llmChunkSize) || 5,
      use_pro_key: llmEnabled && useProKey
    }
  }, {
    signal: streamAbortRef.current.signal,
    onStatus,
    onNewTerms: (terms) => setLoreDb(prev => ({ ...prev, ...terms }))
  });

  // forceReload skips the saved copy, e.g. after changing LLM/grammar settings or a bad scrape
  const fetchChapter = async (targetUrl, { forceReload = false } = {}) => {
    if (!targetUrl) return;
    const requestId = ++requestIdRef.current;
    const isLatest = () => requestId === requestIdRef.current;
    setLoading(true);
    setStatusMessage('Fetching from local database...');
    setError(null);
    fetchFailedRef.current = false;
    failedUrlRef.current = null;
    try {
      let data = forceReload ? null : await getChapter(targetUrl);
      if (!data) {
          data = await (forceReload ? startRequest : requestChapter)(targetUrl, (status) => { if (isLatest()) setStatusMessage(status); });
          await saveChapter(targetUrl, data);
      }
      if (!isLatest()) return; // the user has already moved on to another chapter

      setUrl(targetUrl);
      setLoadedUrl(targetUrl);
      setChapterData(data);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      if (!isLatest()) return;
      setError(err.message);
      failedUrlRef.current = targetUrl;
      if (err instanceof BackendUnreachableError) {
        fetchFailedRef.current = true;
        setBackendOnline(false);
      }
    } finally {
      if (isLatest()) {
        setLoading(false);
        setStatusMessage('');
      }
    }
  };
  useEffect(() => { fetchChapterRef.current = fetchChapter; });
  
  const fetchToc = async (targetUrl) => {
    if (!targetUrl) return;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`${apiUrl.replace(/\/+$/, '')}/api/toc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || 'Failed to load TOC');
      setToc(data);
      setShowToc(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const startBulkScrape = async () => {
    if (!toc || !toc.chapters) return;
    abortFlagRef.current = false;
    setScrapeProgress({ current: 0, total: toc.chapters.length, active: true, message: 'Starting bulk scrape...' });
    
    let failed = 0;
    let stopReason = '';
    for (let i = 0; i < toc.chapters.length; i++) {
        if (abortFlagRef.current) {
             stopReason = `Paused at ${i} of ${toc.chapters.length}. Press Bulk Scrape to continue.`;
             break;
        }
        const chapUrl = toc.chapters[i].url;
        if (!(await getChapter(chapUrl))) {
           try {
             const data = await requestChapter(chapUrl, (status) => setScrapeProgress(prev => ({ ...prev, message: `Chapter ${i+1}: ${status}` })));
             await saveChapter(chapUrl, data);
             // Let GC run to prevent browser freeze
             await new Promise(r => setTimeout(r, 200));
           } catch (e) {
             if (e instanceof BackendUnreachableError) {
               stopReason = `Stopped at ${i} of ${toc.chapters.length}: backend offline. Press Bulk Scrape to continue.`;
               break;
             }
             failed++;
             console.error(`Bulk scrape failed for ${chapUrl}:`, e);
           }
        }
        setScrapeProgress(prev => ({ ...prev, current: i + 1 }));
    }
    if (!stopReason) {
        stopReason = failed
          ? `${toc.chapters.length - failed} chapters saved, ${failed} failed. Press Bulk Scrape to retry them.`
          : `All ${toc.chapters.length} chapters saved.`;
    }
    setScrapeProgress(prev => ({ ...prev, active: false, message: stopReason }));
  };

  const handleNext = () => {
    if (chapterData?.next_url) fetchChapter(chapterData.next_url);
  };

  const handlePrev = () => {
    if (chapterData?.prev_url) fetchChapter(chapterData.prev_url);
  };

  const getFontClass = () => {
    if (fontFamily === 'serif') return 'font-serif';
    if (fontFamily === 'display') return 'font-display';
    return 'font-sans';
  };

  return (
    <div className={`app-container ${getFontClass()}`} style={{ '--font-size': `${fontSize}px`, '--line-height': lineHeight }}>
      {!backendOnline && (
        <div style={{
          background: 'rgba(239, 68, 68, 0.9)',
          color: 'white',
          textAlign: 'center',
          padding: '0.5rem',
          fontSize: '0.875rem',
          fontWeight: '600',
          position: 'sticky',
          top: 0,
          zIndex: 100,
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: '0.5rem',
          backdropFilter: 'blur(8px)',
          borderBottom: '1px solid rgba(255,255,255,0.1)'
        }}>
          <span className="pulse-dot-red" style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%', backgroundColor: '#fff' }}></span>
          Backend Offline (Tailscale/Local). Reconnecting automatically...
          <button 
            onClick={checkHealth} 
            className="setting-btn" 
            style={{ 
              padding: '2px 8px', 
              fontSize: '0.75rem', 
              color: 'white', 
              borderColor: 'white', 
              marginLeft: '1rem',
              background: 'transparent',
              borderRadius: '4px',
              cursor: 'pointer'
            }}
          >
            Retry Now
          </button>
        </div>
      )}
      <nav className="navbar glass-panel" style={{ borderRadius: 0, borderTop: 'none', borderLeft: 'none', borderRight: 'none' }}>
        <button className="controls-toggle" onClick={() => setShowToc(true)} title="Chapter list" aria-label="Chapter list">
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>
        </button>
        <div className="nav-brand" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          NexusReader
          <span 
            title={backendOnline ? "Backend Connected" : "Backend Offline"}
            style={{ 
              width: '8px', 
              height: '8px', 
              borderRadius: '50%', 
              backgroundColor: backendOnline ? '#10b981' : '#ef4444', 
              display: 'inline-block',
              boxShadow: backendOnline ? '0 0 8px #10b981' : '0 0 8px #ef4444' 
            }}
          />
        </div>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button className="controls-toggle" onClick={() => setShowSearch(!showSearch)} title="Open a URL" aria-label="Open a URL">
            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          </button>
          <button className="controls-toggle" onClick={() => setShowBookmarks(!showBookmarks)} title="Bookmarks" aria-label="Bookmarks">
            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>
          </button>
          <button className="controls-toggle" onClick={() => setShowSettings(!showSettings)} title="Settings" aria-label="Settings">
            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
          </button>
        </div>
      </nav>

      {/* TOC Sidebar */}
      <div className={`toc-sidebar glass-panel ${showToc ? 'open' : ''}`} style={{ borderRadius: 0 }}>
        <div className="toc-header">
          <h2 style={{ fontSize: '1.2rem', fontFamily: 'Outfit, sans-serif' }}>{toc ? toc.novel_title : 'Table of Contents'}</h2>
          <button className="toc-close" onClick={() => setShowToc(false)} aria-label="Close">&times;</button>
        </div>
        
        {!scrapeProgress.active && scrapeProgress.message && (
          <div role="status" style={{ marginBottom: '1rem', fontSize: '0.85rem' }}>{scrapeProgress.message}</div>
        )}
        {scrapeProgress.active && (
          <div style={{ marginBottom: '1rem' }}>
            <div className="progress-container">
              <div className="progress-bar" style={{ width: `${(scrapeProgress.current / scrapeProgress.total) * 100}%` }}></div>
            </div>
            <div className="progress-text">Scraped: {scrapeProgress.current} / {scrapeProgress.total} chapters</div>
            {scrapeProgress.message && (
              <div style={{ fontSize: '0.75rem', marginTop: '0.5rem', opacity: 0.7, textAlign: 'center', wordBreak: 'break-word' }}>
                {scrapeProgress.message}
              </div>
            )}
            <button className="btn" style={{ padding: '0.2rem 0.5rem', fontSize: '0.75rem', marginTop: '0.5rem', width: '100%', justifyContent: 'center' }} onClick={() => abortFlagRef.current = true}>Pause Scraping</button>
          </div>
        )}

        <input 
          type="text" 
          placeholder="Search chapter..." 
          className="toc-search" 
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        
        <ul className="toc-list">
          {!toc && <p style={{opacity: 0.7, fontSize: '0.9rem'}}>Fetch TOC to load chapters.</p>}
          {toc?.chapters?.filter(c => c.title.toLowerCase().includes(searchQuery.toLowerCase())).map((chap, i) => (
            <li key={i}>
              <button 
                className={`toc-item ${chap.url === chapterData?.url ? 'active' : ''}`}
                onClick={() => { setShowToc(false); fetchChapter(chap.url); }}
              >
                {chap.title}
              </button>
            </li>
          ))}
        </ul>
      </div>

      {/* Bookmarks Sidebar */}
      <div className={`toc-sidebar glass-panel ${showBookmarks ? 'open' : ''}`} style={{ borderRadius: 0, right: 0, left: 'auto', transform: showBookmarks ? 'translateX(0)' : 'translateX(100%)' }}>
        <div className="toc-header">
          <h2 style={{ fontSize: '1.2rem', fontFamily: 'Outfit, sans-serif' }}>Bookmarks</h2>
          <button className="toc-close" onClick={() => setShowBookmarks(false)} aria-label="Close">&times;</button>
        </div>
        <ul className="toc-list">
          {bookmarks.length === 0 && <p style={{opacity: 0.7, fontSize: '0.9rem'}}>No bookmarks yet.</p>}
          {bookmarks.map((bm, i) => (
            <li key={i} style={{ display: 'flex', gap: '0.5rem' }}>
              <button 
                className="toc-item"
                style={{ flex: 1 }}
                onClick={() => { setShowBookmarks(false); setUrl(bm.url); fetchChapter(bm.url); }}
              >
                {bm.title}
              </button>
              <button className="btn" style={{ padding: '0.2rem 0.5rem', background: '#ef4444' }} onClick={() => setBookmarks(bookmarks.filter((_, idx) => idx !== i))}>&times;</button>
            </li>
          ))}
        </ul>
      </div>

      {showSettings && (
        <div className="settings-modal glass-panel animate-fade-in">
          <div className="settings-group">
            <h3>Backend Connection</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
              <label style={{ fontSize: '0.75rem', opacity: 0.8 }}>Server Endpoint URL:</label>
              <input 
                type="text" 
                className="url-input" 
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
                style={{ padding: '0.5rem', fontSize: '0.875rem', borderRadius: '8px' }}
                placeholder="http://localhost:8000"
              />
            </div>
          </div>

          <div className="settings-group">
            <h3>Theme</h3>
            <div className="button-group">
              <button className={`setting-btn ${theme === 'light' ? 'active' : ''}`} onClick={() => setTheme('light')}>Light</button>
              <button className={`setting-btn ${theme === 'sepia' ? 'active' : ''}`} onClick={() => setTheme('sepia')}>Sepia</button>
              <button className={`setting-btn ${theme === 'dark' ? 'active' : ''}`} onClick={() => setTheme('dark')}>Dark</button>
            </div>
          </div>
          
          <div className="settings-group">
            <h3>Font Family</h3>
            <div className="button-group">
              <button className={`setting-btn font-sans ${fontFamily === 'sans' ? 'active' : ''}`} onClick={() => setFontFamily('sans')}>Sans</button>
              <button className={`setting-btn font-serif ${fontFamily === 'serif' ? 'active' : ''}`} onClick={() => setFontFamily('serif')}>Serif</button>
              <button className={`setting-btn font-display ${fontFamily === 'display' ? 'active' : ''}`} onClick={() => setFontFamily('display')}>Display</button>
            </div>
          </div>

          <div className="settings-group">
            <h3>Font Size ({fontSize}px)</h3>
            <div className="button-group">
              <button className="setting-btn" onClick={() => setFontSize(f => Math.max(12, f - 2))}>A-</button>
              <button className="setting-btn" onClick={() => setFontSize(f => Math.min(32, f + 2))}>A+</button>
            </div>
          </div>

          <div className="settings-group">
            <h3>Line Spacing ({lineHeight.toFixed(1)})</h3>
            <div className="button-group">
              <button className="setting-btn" onClick={() => setLineHeight(l => Math.max(1.0, l - 0.1))}>-</button>
              <button className="setting-btn" onClick={() => setLineHeight(l => Math.min(3.0, l + 0.1))}>+</button>
            </div>
          </div>

          <div className="settings-group">
            <h3>NLP Features</h3>
            <div className="button-group">
              <button className={`setting-btn ${enableGrammar ? 'active' : ''}`} onClick={() => setEnableGrammar(!enableGrammar)}>
                Auto Grammar Fix
              </button>
            </div>
            <p style={{ fontSize: '0.75rem', marginTop: '0.5rem', opacity: 0.7 }}>Character correction is always active.</p>
          </div>

          <div className="settings-group">
            <h3>LLM Failsafe</h3>
            <div className="button-group" style={{ marginBottom: '0.5rem' }}>
              <button className={`setting-btn ${llmEnabled ? 'active' : ''}`} onClick={() => setLlmEnabled(!llmEnabled)}>
                {llmEnabled ? 'Enabled' : 'Disabled'}
              </button>
            </div>
            {llmEnabled && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginTop: '0.5rem' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.875rem', cursor: 'pointer', padding: '0.5rem 0' }}>
                  <input type="checkbox" checked={useProKey} onChange={(e) => setUseProKey(e.target.checked)} />
                  <span>Use our API key <span style={{ background: '#ffd700', color: '#000', padding: '2px 6px', borderRadius: '4px', fontSize: '0.7rem', fontWeight: 'bold', marginLeft: '4px' }}>PRO</span></span>
                </label>

                {!useProKey && (
                  <>
                    <select 
                      className="url-input" 
                      value={llmProvider} 
                      aria-label="AI provider"
                      onChange={(e) => {
                        setLlmProvider(e.target.value);
                        setLlmModel(LLM_PROVIDERS[e.target.value].model); // model names differ between providers
                      }}
                      style={{ padding: '0.5rem', fontSize: '0.875rem', borderRadius: '8px' }}
                    >
                      {Object.entries(LLM_PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.name}</option>)}
                    </select>
                    <input 
                      type="text" 
                      placeholder={`Model (${LLM_PROVIDERS[llmProvider]?.model || 'name shown by "ollama list"'})`} 
                      className="url-input" 
                      value={llmModel}
                      onChange={(e) => setLlmModel(e.target.value)}
                      style={{ padding: '0.5rem', fontSize: '0.875rem', borderRadius: '8px' }}
                    />
                    <input 
                      type="password" 
                      placeholder={llmProvider === 'ollama' ? 'API Key (not needed)' : 'API Key'} 
                      className="url-input" 
                      value={llmApiKey}
                      onChange={(e) => setLlmApiKey(e.target.value)}
                      style={{ padding: '0.5rem', fontSize: '0.875rem', borderRadius: '8px' }}
                    />
                  </>
                )}
                
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.5rem' }}>
                  <label style={{ fontSize: '0.875rem' }}>Sentences per LLM Chunk (Batch size):</label>
                  <input 
                    type="number" 
                    className="url-input" 
                    value={llmChunkSize}
                    onChange={(e) => setLlmChunkSize(e.target.value)}
                    style={{ padding: '0.5rem', fontSize: '0.875rem', borderRadius: '8px', width: '80px' }}
                    min="1"
                    max="50"
                  />
                </div>
              </div>
            )}
          </div>
          
          <div className="settings-group">
            <h3>Character Database (Wiki Scrape)</h3>
            <p style={{ fontSize: '0.75rem', marginBottom: '0.5rem', opacity: 0.7 }}>Fetch names/aliases from Fandom/Wiki URL. Requires LLM to be enabled.</p>
            <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem' }}>
              <input 
                type="text" 
                id="wiki-url"
                placeholder="https://novel-name.fandom.com/wiki/Characters" 
                className="url-input" 
                style={{ padding: '0.5rem', fontSize: '0.875rem', borderRadius: '8px' }}
              />
              <button 
                className="btn" 
                style={{ padding: '0.5rem 1rem', fontSize: '0.875rem' }}
                onClick={async () => {
                  const url = document.getElementById('wiki-url').value;
                  if (!url) return;
                  if (!llmReady) {
                    alert('LLM API Key is required to extract character aliases.');
                    return;
                  }
                  document.getElementById('wiki-btn').innerText = 'Scraping...';
                  try {
                    const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/api/character-db`, {
                      method: 'POST',
                      headers: {'Content-Type': 'application/json'},
                      body: JSON.stringify({ url, llm_config: { api_key: llmApiKey, model: fullModel, use_pro_key: useProKey } })
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.detail);
                    setCharDb(data.character_db);
                    alert(`Successfully extracted ${Object.keys(data.character_db).length} characters!`);
                  } catch(e) {
                    alert(`Error: ${e.message}`);
                  } finally {
                    document.getElementById('wiki-btn').innerText = 'Extract';
                  }
                }}
                id="wiki-btn"
              >Extract</button>
            </div>
            <div style={{ fontSize: '0.75rem', opacity: 0.8, maxHeight: '80px', overflowY: 'auto', background: 'var(--bg-color)', padding: '0.5rem', borderRadius: '4px' }}>
              {Object.keys(charDb).length > 0 ? (
                <pre style={{ margin: 0 }}>{JSON.stringify(charDb, null, 2)}</pre>
              ) : "No characters loaded."}
            </div>
            {Object.keys(charDb).length > 0 && (
              <button className="btn" style={{ background: '#ef4444', marginTop: '0.5rem', fontSize: '0.75rem', padding: '0.3rem' }} onClick={() => setCharDb({})}>Clear DB</button>
            )}
          </div>

          <div className="settings-group">
            <h3>Lore & Glossary DB (Auto-Translation)</h3>
            <p style={{ fontSize: '0.75rem', marginBottom: '0.5rem', opacity: 0.7 }}>Scrape current novel URL to extract genre-appropriate translated terms. Requires LLM.</p>
            <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem' }}>
              <button 
                className="btn" 
                style={{ padding: '0.5rem 1rem', fontSize: '0.875rem', width: '100%', justifyContent: 'center' }}
                onClick={async () => {
                  if (!url) {
                    alert('Please load a chapter URL first!');
                    return;
                  }
                  if (!llmReady) {
                    alert('LLM API Key is required to extract lore.');
                    return;
                  }
                  document.getElementById('lore-btn').innerText = 'Extracting...';
                  try {
                    const res = await fetch(`${apiUrl.replace(/\/+$/, '')}/api/extract-lore`, {
                      method: 'POST',
                      headers: {'Content-Type': 'application/json'},
                      body: JSON.stringify({ url, llm_config: { api_key: llmApiKey, model: fullModel, use_pro_key: useProKey } })
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.detail);
                    setLoreDb(prev => ({...prev, ...data.lore_db}));
                    alert(`Successfully extracted ${Object.keys(data.lore_db).length} terms!`);
                  } catch(e) {
                    alert(`Error: ${e.message}`);
                  } finally {
                    document.getElementById('lore-btn').innerText = 'Extract Lore';
                  }
                }}
                id="lore-btn"
              >Extract Lore from Current Chapter</button>
            </div>
            <div style={{ fontSize: '0.75rem', opacity: 0.8, maxHeight: '80px', overflowY: 'auto', background: 'var(--bg-color)', padding: '0.5rem', borderRadius: '4px' }}>
              {Object.keys(loreDb).length > 0 ? (
                <pre style={{ margin: 0 }}>{JSON.stringify(loreDb, null, 2)}</pre>
              ) : "No terms loaded."}
            </div>
            {Object.keys(loreDb).length > 0 && (
              <button className="btn" style={{ background: '#ef4444', marginTop: '0.5rem', fontSize: '0.75rem', padding: '0.3rem' }} onClick={() => setLoreDb({})}>Clear Glossary</button>
            )}
          </div>
          
          <button className="btn" style={{ width: '100%', justifyContent: 'center', marginTop: '1rem', background: saveAnim ? '#10b981' : 'var(--accent-color)' }} onClick={() => {
            setSaveAnim(true);
            setTimeout(() => {
                setSaveAnim(false);
                setShowSettings(false);
            }, 800);
          }}>
             {saveAnim ? '✓ Saved' : 'Save Settings'}
          </button>
        </div>
      )}

      {showSearch && (
        <div className="input-group animate-fade-in" style={{ paddingBottom: '1rem', borderBottom: '1px solid var(--panel-border)', background: 'var(--panel-bg)' }}>
          <input 
            type="text" 
            className="url-input" 
            value={url} 
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Paste novel URL here..."
            onKeyDown={(e) => e.key === 'Enter' && fetchChapter(url)}
          />
          <button className="btn" onClick={() => fetchChapter(url)}>Load Chapter</button>
          <button className="btn" style={{background: 'var(--text-color)', color: 'var(--bg-color)'}} onClick={() => fetchToc(url)}>Fetch TOC</button>
          {toc && !scrapeProgress.active && (
            <button className="btn" style={{background: '#10b981'}} onClick={startBulkScrape}>Bulk Scrape</button>
          )}
        </div>
      )}

      <main className="reader-container">
        {loading && (
          <div className="loader" style={{ flexDirection: 'column', gap: '1rem' }}>
            <div className="spinner"></div>
            {statusMessage && <div style={{ fontSize: '1rem', fontWeight: '500', color: 'var(--text-color)' }}>{statusMessage}</div>}
          </div>
        )}
        
        {error && (
          <div style={{ color: '#ef4444', textAlign: 'center', padding: '2rem' }}>
            <h2>Error Loading Chapter</h2>
            <p>{error}</p>
            <button className="btn" style={{ margin: '1rem auto 0' }} onClick={() => fetchChapter(failedUrlRef.current || url)}>Try Again</button>
          </div>
        )}

        {!loading && !error && chapterData && (
          <div className="animate-fade-in">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '1rem', margin: '0 auto 2rem auto', maxWidth: '80%' }}>
                <h1 className="chapter-title" style={{ marginBottom: 0, textAlign: 'center' }}>{chapterData.title}</h1>
                <button className="btn" style={{ padding: '0.5rem', flexShrink: 0 }} onClick={() => fetchChapter(loadedUrl, { forceReload: true })} title="Download this chapter again with the current settings" aria-label="Reload chapter">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"></path><path d="M21 3v5h-5"></path></svg>
                </button>
                <button className="btn" style={{ padding: '0.5rem', flexShrink: 0 }} onClick={() => {
                    const exists = bookmarks.find(b => b.url === chapterData.url);
                    if (exists) {
                        setBookmarks(bookmarks.filter(b => b.url !== chapterData.url));
                    } else {
                        setBookmarks([...bookmarks, {url: chapterData.url, title: chapterData.title}]);
                    }
                }} title={bookmarks.find(b => b.url === chapterData.url) ? "Remove Bookmark" : "Add Bookmark"}>
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill={bookmarks.find(b => b.url === chapterData.url) ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg>
                </button>
            </div>
            {chapterData.warning && (
              <p role="status" style={{ maxWidth: '80%', margin: '0 auto 1.5rem', padding: '0.75rem 1rem', borderRadius: '8px', border: '1px solid #f59e0b', fontSize: '0.875rem' }}>
                {chapterData.warning} After fixing it in the settings, press the reload button above.
              </p>
            )}
            <div 
              className="chapter-content"
              dangerouslySetInnerHTML={{ __html: chapterData.content_html }} 
            />
          </div>
        )}
      </main>

      {!loading && !error && chapterData && (
        <div className="bottom-nav glass-panel" style={{ borderRadius: '16px 16px 0 0', borderBottom: 'none', borderLeft: 'none', borderRight: 'none' }}>
          <button className="btn" disabled={!chapterData.prev_url} onClick={handlePrev}>
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6"/></svg>
            Prev
          </button>
          <button className="btn" disabled={!chapterData.next_url} onClick={handleNext}>
            Next
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m9 18 6-6-6-6"/></svg>
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
