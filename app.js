/* ==========================================================================
   Nova — AI Assistant (browser app)
   --------------------------------------------------------------------------
   Works in three ways:
     1. Demo mode      — sample replies, no key, no network.
     2. Browser key    — your own Gemini / OpenRouter key, saved only in
                         this browser's localStorage and sent straight to the
                         provider. Good for personal use.
     3. Server AI      — calls this site's /api/chat proxy (api/chat.js) so
                         the key stays secret on the server. Best for a public
                         website.

   ⚠ Never hard-code an API key in this file. Public client code is visible
     to everyone who visits the site.
   ========================================================================== */

(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     Constants, state & tiny helpers
     ------------------------------------------------------------------------ */

  const SETTINGS_KEY = 'nova.settings.v1';
  const CHATS_KEY = 'nova.chats.v1';
  const ACTIVE_KEY = 'nova.active.v1';

  const DEFAULT_SETTINGS = {
    provider: 'demo',
    geminiKey: '',
    geminiModel: 'gemini-flash-latest',
    openrouterKey: '',
    openrouterModel: 'openrouter/free',
    systemPrompt: '',
    theme: 'dark',
  };

  const DEFAULT_SYSTEM_PROMPT =
    'You are Nova, a friendly, sharp and helpful AI assistant. ' +
    'Answer clearly and concisely. Use Markdown when it helps (short paragraphs, lists, code blocks with language tags). ' +
    'If you are unsure about something, say so instead of inventing facts.';

  const GEMINI_MODELS = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'];
  const OPENROUTER_MODELS = ['openrouter/free', 'openrouter/auto'];

  const MAX_HISTORY = 24; // messages sent to the model per request
  const MAX_CHARS = 4000; // keep in sync with textarea maxlength

  const $ = (id) => document.getElementById(id);

  const state = {
    settings: loadSettings(),
    chats: loadChats(),
    chatId: loadActiveId(),
    streaming: false,
    abortController: null,
    server: null, // { provider, model } when /api/chat is available
    saveTimer: null,
  };

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function clampText(text, max) {
    text = String(text || '');
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (raw == null) return fallback;
      const value = JSON.parse(raw);
      return value == null ? fallback : value;
    } catch (e) {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadSettings() {
    const saved = readJSON(SETTINGS_KEY, {});
    const merged = Object.assign({}, DEFAULT_SETTINGS, saved && typeof saved === 'object' ? saved : {});
    if (!['demo', 'gemini', 'openrouter', 'server'].includes(merged.provider)) merged.provider = 'demo';
    if (merged.theme !== 'light') merged.theme = 'dark';
    return merged;
  }

  function loadChats() {
    const raw = readJSON(CHATS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && Array.isArray(c.messages));
  }

  function loadActiveId() {
    try {
      return localStorage.getItem(ACTIVE_KEY) || null;
    } catch (e) {
      return null;
    }
  }

  function saveSettings() {
    writeJSON(SETTINGS_KEY, state.settings);
  }

  function saveChats() {
    if (!writeJSON(CHATS_KEY, state.chats)) {
      toast('Could not save chats — browser storage is full or blocked.');
    }
  }

  function saveActive() {
    try {
      if (state.chatId) localStorage.setItem(ACTIVE_KEY, state.chatId);
      else localStorage.removeItem(ACTIVE_KEY);
    } catch (e) {}
  }

  function currentChat() {
    return state.chats.find((c) => c.id === state.chatId) || null;
  }

  function escapeHTML(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function relativeTime(ts) {
    const diff = Date.now() - (ts || 0);
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + 'm ago';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    const days = Math.floor(hrs / 24);
    if (days < 7) return days + 'd ago';
    return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  /* ------------------------------------------------------------------------
     Markdown renderer (safe: escapes all raw HTML)
     ------------------------------------------------------------------------ */

  function safeUrl(url) {
    try {
      const u = new URL(url, window.location.href);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') return url;
    } catch (e) {}
    return null;
  }

  function renderInline(raw) {
    let out = '';
    let i = 0;
    const text = String(raw);
    const isWordChar = (ch) => !!ch && /[A-Za-z0-9]/.test(ch);

    while (i < text.length) {
      const rest = text.slice(i);
      let m;

      // newline → line break
      if (rest[0] === '\n') {
        out += '<br>';
        i += 1;
        continue;
      }

      // inline code
      m = /^`([^`\n]+)`/.exec(rest);
      if (m) {
        out += '<code>' + escapeHTML(m[1]) + '</code>';
        i += m[0].length;
        continue;
      }

      // [label](url)
      m = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(rest);
      if (m) {
        const url = safeUrl(m[2]);
        if (url) {
          out +=
            '<a href="' +
            escapeHTML(url) +
            '" target="_blank" rel="noopener noreferrer">' +
            renderInline(m[1]) +
            '</a>';
        } else {
          out += escapeHTML(m[0]);
        }
        i += m[0].length;
        continue;
      }

      // **bold** or __bold__ (underscores must sit on word boundaries)
      m = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1(?![A-Za-z0-9_])/.exec(rest);
      if (m && (m[1] === '**' || (!isWordChar(text[i - 1]) && text[i - 1] !== '_'))) {
        out += '<strong>' + renderInline(m[2]) + '</strong>';
        i += m[0].length;
        continue;
      }

      // ~~strike~~
      m = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest);
      if (m) {
        out += '<del>' + renderInline(m[1]) + '</del>';
        i += m[0].length;
        continue;
      }

      // *italic* or _italic_
      m = /^\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/.exec(rest);
      if (m) {
        out += '<em>' + renderInline(m[1]) + '</em>';
        i += m[0].length;
        continue;
      }
      m = /^_(?=[^\s_])([^_\n]*?[^\s_])_(?![A-Za-z0-9_])/.exec(rest);
      if (m && !isWordChar(text[i - 1]) && text[i - 1] !== '_') {
        out += '<em>' + renderInline(m[1]) + '</em>';
        i += m[0].length;
        continue;
      }

      // bare URLs
      m = /^https?:\/\/[^\s<>"']+/.exec(rest);
      if (m) {
        let url = m[0];
        let trailing = '';
        while (/[.,;:!?)]$/.test(url)) {
          trailing = url.slice(-1) + trailing;
          url = url.slice(0, -1);
        }
        const safe = safeUrl(url);
        if (safe) {
          out +=
            '<a href="' +
            escapeHTML(safe) +
            '" target="_blank" rel="noopener noreferrer">' +
            escapeHTML(url) +
            '</a>' +
            escapeHTML(trailing);
        } else {
          out += escapeHTML(m[0]);
        }
        i += m[0].length;
        continue;
      }

      out += escapeHTML(rest[0]);
      i += 1;
    }
    return out;
  }

  function codeBlockHTML(lang, code) {
    const label = (lang || 'code').replace(/[^A-Za-z0-9_+#.-]/g, '').slice(0, 24) || 'code';
    return (
      '<div class="code-block">' +
      '<div class="code-head"><span>' +
      escapeHTML(label) +
      '</span><button type="button" class="code-copy" data-copy-code>Copy</button></div>' +
      '<pre><code>' +
      escapeHTML(code) +
      '</code></pre></div>'
    );
  }

  function renderMarkdown(raw) {
    const text = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    let html = '';
    let i = 0;

    const isListLine = (line) => /^(\s*)([-*+]|\d+[.)])\s+/.test(line);
    const indentOf = (line) => {
      const m = /^(\s*)/.exec(line);
      return m[1].replace(/\t/g, '  ').length;
    };

    function parseList(start, baseIndent) {
      const first = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[start]);
      const ordered = /\d/.test(first[2]);
      let htmlOut = ordered ? '<ol>' : '<ul>';
      let idx = start;

      while (idx < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[idx]);
        if (!m) break;
        const indent = indentOf(lines[idx]);
        if (indent < baseIndent) break;
        if (indent > baseIndent) {
          // Stray deeper line without a parent — treat as part of the list.
          const sub = parseList(idx, indent);
          htmlOut = htmlOut.replace(/<\/li>$/, sub.html + '</li>');
          idx = sub.next;
          continue;
        }
        if (/\d/.test(m[2]) !== ordered) break;

        let content = m[3];
        idx += 1;
        let children = '';

        while (idx < lines.length) {
          const next = lines[idx];
          if (!next.trim()) break;
          const nm = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(next);
          if (nm && indentOf(next) > baseIndent) {
            const sub = parseList(idx, indentOf(next));
            children += sub.html;
            idx = sub.next;
            continue;
          }
          // Indented continuation of this item
          if (!nm && indentOf(next) > baseIndent) {
            content += ' ' + next.trim();
            idx += 1;
            continue;
          }
          break;
        }

        htmlOut += '<li>' + renderInline(content) + children + '</li>';
      }

      htmlOut += ordered ? '</ol>' : '</ul>';
      return { html: htmlOut, next: idx };
    }

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fence = /^```\s*([^\s`]*)\s*$/.exec(line);
      if (fence) {
        const lang = fence[1];
        const buf = [];
        i += 1;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) {
          buf.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1; // skip closing fence (or EOF)
        html += codeBlockHTML(lang, buf.join('\n'));
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Heading
      const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) {
        const level = Math.min(5, Math.max(2, heading[1].length + 1));
        html += '<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>';
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        html += '<hr>';
        i += 1;
        continue;
      }

      // Blockquote
      if (/^>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^>\s?/, ''));
          i += 1;
        }
        html += '<blockquote>' + renderInline(buf.join('\n')) + '</blockquote>';
        continue;
      }

      // List
      if (isListLine(line)) {
        const list = parseList(i, indentOf(line));
        html += list.html;
        i = list.next;
        continue;
      }

      // Paragraph — gather until blank line or another block starts
      const para = [];
      while (i < lines.length) {
        const l = lines[i];
        if (
          !l.trim() ||
          /^```/.test(l) ||
          /^#{1,6}\s/.test(l) ||
          /^>\s?/.test(l) ||
          /^(-{3,}|\*{3,}|_{3,})\s*$/.test(l) ||
          isListLine(l)
        ) {
          break;
        }
        para.push(l.trim());
        i += 1;
      }
      html += '<p>' + renderInline(para.join('\n')) + '</p>';
    }

    return html;
  }

  /* ------------------------------------------------------------------------
     Icons, element cache & toast
     ------------------------------------------------------------------------ */

  const ICON_SPARK =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.2c.9 4.9 4 8 8.9 8.9-4.9.9-8 4-8.9 8.9-.9-4.9-4-8-8.9-8.9 4.9-.9 8-4 8.9-8.9Z"/></svg>';
  const ICON_USER =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/></svg>';
  const ICON_CHAT =
    '<svg class="chat-item-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8Z"/></svg>';
  const ICON_TRASH =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5"/></svg>';
  const ICON_COPY =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>';
  const ICON_RETRY =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/></svg>';

  const els = {};

  function cacheEls() {
    [
      'app', 'sidebarScrim', 'sidebar', 'brandLink', 'sidebarClose', 'newChatBtn', 'chatList',
      'openSettingsBtn', 'settingsSub', 'menuBtn', 'chatTitle', 'modeBadge', 'modeLabel',
      'newChatTopBtn', 'themeBtn', 'chatScroll', 'welcome', 'welcomeNote', 'messages',
      'composer', 'input', 'sendBtn', 'stopBtn', 'settingsModal', 'closeSettingsBtn',
      'settingsForm', 'serverOption', 'geminiKey', 'geminiModel', 'geminiModels',
      'openrouterKey', 'openrouterModel', 'openrouterModels', 'serverNote', 'systemPrompt',
      'clearAllBtn', 'saveSettingsBtn', 'toast', 'suggestions',
    ].forEach((id) => {
      els[id] = $(id);
    });
  }

  let toastTimer = null;
  function toast(message) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2600);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ------------------------------------------------------------------------
     Mode labels & welcome note
     ------------------------------------------------------------------------ */

  function providerName(provider) {
    return { demo: 'Demo mode', gemini: 'Google Gemini', openrouter: 'OpenRouter', server: 'Server AI' }[provider] || 'Demo mode';
  }

  function activeProvider() {
    const p = state.settings.provider;
    if (p === 'gemini' && state.settings.geminiKey) return 'gemini';
    if (p === 'openrouter' && state.settings.openrouterKey) return 'openrouter';
    if (p === 'server' && state.server) return 'server';
    return 'demo';
  }

  function modeLabelText() {
    const p = activeProvider();
    if (p === 'gemini') return 'Gemini · ' + (state.settings.geminiModel || 'gemini-flash-latest');
    if (p === 'openrouter') return 'OpenRouter · ' + (state.settings.openrouterModel || 'openrouter/free');
    if (p === 'server') return 'Server AI · ' + (state.server.model || state.server.provider || 'ready');
    return 'Demo mode';
  }

  function refreshModeUI() {
    const p = activeProvider();
    els.modeBadge.dataset.mode = p;
    els.modeLabel.textContent = modeLabelText();
    els.modeBadge.title = 'Current AI mode: ' + providerName(p);
    els.modeBadge.setAttribute('aria-label', 'Current AI mode: ' + modeLabelText());
    els.settingsSub.textContent = p === 'demo' ? 'Demo mode' : modeLabelText();

    if (p === 'demo') {
      els.welcomeNote.innerHTML =
        "You're in <strong>Demo mode</strong> — replies are sample text. " +
        '<button class="link-btn" id="welcomeKeyBtn" type="button">Add a free API key</button> to chat for real.';
    } else if (p === 'server') {
      els.welcomeNote.innerHTML =
        "You're connected to <strong>Server AI</strong> — just start chatting. No key needed in this browser.";
    } else {
      const name = providerName(p);
      els.welcomeNote.innerHTML =
        'Using <strong>your ' + name + ' key</strong> saved in this browser. Messages go straight to ' + name + '.';
    }
  }

  function updateTopbar() {
    const chat = currentChat();
    els.chatTitle.textContent = chat && chat.messages.length ? chat.title : 'New chat';
    document.title = (chat && chat.messages.length ? chat.title + ' — ' : '') + 'Nova — Your AI Assistant';
  }

  /* ------------------------------------------------------------------------
     Sidebar: chat list
     ------------------------------------------------------------------------ */

  function renderSidebar() {
    const chats = state.chats.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!chats.length) {
      els.chatList.innerHTML = '<p class="chat-empty">No chats yet. Start one above — it will be saved here automatically.</p>';
      return;
    }
    els.chatList.innerHTML = chats
      .map((chat) => {
        const active = chat.id === state.chatId ? ' active' : '';
        const when = relativeTime(chat.updatedAt || chat.createdAt);
        return (
          '<div class="chat-item' + active + '" data-chat-id="' + escapeHTML(chat.id) + '">' +
          '<button class="chat-item-main" type="button" data-open-chat aria-label="Open chat: ' + escapeHTML(chat.title) + '">' +
          ICON_CHAT +
          '<span class="chat-item-text">' +
          '<span class="chat-item-title">' + escapeHTML(chat.title || 'New chat') + '</span>' +
          '<span class="chat-item-time">' + escapeHTML(when) + '</span>' +
          '</span>' +
          '</button>' +
          '<button class="chat-delete" type="button" data-delete-chat aria-label="Delete chat" title="Delete chat">' +
          ICON_TRASH +
          '</button>' +
          '</div>'
        );
      })
      .join('');
  }

  function openChat(id) {
    if (state.streaming) {
      toast('Stop the current reply before switching chats.');
      return;
    }
    if (!state.chats.some((c) => c.id === id)) return;
    state.chatId = id;
    saveActive();
    closeSidebar();
    renderSidebar();
    updateTopbar();
    renderMessages();
    scrollToBottom(true);
  }

  function deleteChat(id) {
    const chat = state.chats.find((c) => c.id === id);
    if (!chat) return;
    if (state.streaming && state.chatId === id) {
      toast('Stop the current reply first.');
      return;
    }
    if (!window.confirm('Delete "' + clampText(chat.title || 'this chat', 60) + '"? This cannot be undone.')) return;
    state.chats = state.chats.filter((c) => c.id !== id);
    if (state.chatId === id) {
      state.chatId = null;
      saveActive();
      renderMessages();
    }
    saveChats();
    renderSidebar();
    updateTopbar();
    toast('Chat deleted');
  }

  function startNewChat() {
    if (state.streaming) {
      toast('Stop the current reply first.');
      return;
    }
    state.chatId = null;
    saveActive();
    closeSidebar();
    renderSidebar();
    updateTopbar();
    renderMessages();
    els.input.focus();
  }

  /* ------------------------------------------------------------------------
     Messages rendering
     ------------------------------------------------------------------------ */

  function makeTitle(text) {
    const clean = String(text).replace(/\s+/g, ' ').trim();
    return clean.length > 46 ? clean.slice(0, 45).trimEnd() + '…' : clean || 'New chat';
  }

  function createMessageEl(msg, isLastAssistant) {
    const isUser = msg.role === 'user';
    const article = document.createElement('article');
    article.className = 'msg ' + (isUser ? 'msg-user' : 'msg-assistant');
    article.dataset.msgId = msg.id;
    if (msg.error) article.classList.add('msg-error');
    if (msg.streaming) article.classList.add('streaming');

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.innerHTML = isUser ? ICON_USER : ICON_SPARK;

    const body = document.createElement('div');
    body.className = 'msg-body';

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const author = document.createElement('span');
    author.className = 'msg-author';
    author.textContent = isUser ? 'You' : 'Nova';
    meta.appendChild(author);

    if (!isUser && msg.model) {
      const model = document.createElement('span');
      model.className = 'msg-model';
      model.textContent = msg.model;
      meta.appendChild(model);
    }

    const time = document.createElement('span');
    time.className = 'msg-time';
    time.textContent = formatTime(msg.time);
    meta.appendChild(time);

    const content = document.createElement('div');
    content.className = 'msg-content';
    if (isUser) {
      content.textContent = msg.content;
    } else if (msg.error) {
      content.textContent = msg.content;
    } else {
      content.classList.add('md');
      content.innerHTML = renderMarkdown(msg.content);
    }

    body.appendChild(meta);
    body.appendChild(content);

    // Actions
    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    if (!isUser && !msg.streaming) {
      if (msg.content && !msg.error) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'msg-action';
        copyBtn.dataset.action = 'copy';
        copyBtn.innerHTML = ICON_COPY + '<span>Copy</span>';
        actions.appendChild(copyBtn);
      }
      if (isLastAssistant && !state.streaming) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'msg-action';
        retryBtn.dataset.action = 'regenerate';
        retryBtn.innerHTML = ICON_RETRY + '<span>' + (msg.error ? 'Try again' : 'Regenerate') + '</span>';
        actions.appendChild(retryBtn);
      }
    }

    if (actions.childNodes.length) body.appendChild(actions);

    article.appendChild(avatar);
    article.appendChild(body);
    return article;
  }

  function renderMessages() {
    const chat = currentChat();
    const msgs = chat ? chat.messages : [];
    const hasMessages = msgs.length > 0;
    els.welcome.hidden = hasMessages;
    els.messages.innerHTML = '';
    state.streamEl = null;

    if (!hasMessages) return;

    let lastAssistant = -1;
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i].role === 'assistant') {
        lastAssistant = i;
        break;
      }
    }

    const frag = document.createDocumentFragment();
    msgs.forEach((msg, index) => {
      frag.appendChild(createMessageEl(msg, index === lastAssistant));
    });
    els.messages.appendChild(frag);

    const streamingMsg = msgs.find((m) => m.streaming);
    if (streamingMsg) {
      state.streamEl = els.messages.querySelector('.msg[data-msg-id="' + streamingMsg.id + '"] .msg-content');
    }
  }

  function isNearBottom() {
    const el = els.chatScroll;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  }

  function scrollToBottom(force) {
    const el = els.chatScroll;
    if (force || isNearBottom()) el.scrollTop = el.scrollHeight;
  }

  function paintStream(msg, stick) {
    if (!state.streamEl) return;
    if (!msg.content) {
      state.streamEl.innerHTML = '<span class="typing" aria-label="Nova is typing"><i></i><i></i><i></i></span>';
    } else {
      state.streamEl.innerHTML = renderMarkdown(msg.content) + '<span class="caret" aria-hidden="true"></span>';
    }
    if (stick) scrollToBottom(true);
  }

  /* ------------------------------------------------------------------------
     Theme & sidebar (mobile drawer)
     ------------------------------------------------------------------------ */

  function applyTheme() {
    const light = state.settings.theme === 'light';
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', light ? '#f4f4fb' : '#07070f');
    els.themeBtn.setAttribute('aria-label', light ? 'Switch to dark theme' : 'Switch to light theme');
  }

  function toggleTheme() {
    state.settings.theme = state.settings.theme === 'light' ? 'dark' : 'light';
    applyTheme();
    saveSettings();
  }

  function openSidebar() {
    els.app.classList.add('sidebar-open');
    els.menuBtn.setAttribute('aria-expanded', 'true');
  }

  function closeSidebar() {
    els.app.classList.remove('sidebar-open');
    els.menuBtn.setAttribute('aria-expanded', 'false');
  }

  /* ------------------------------------------------------------------------
     AI providers
     ------------------------------------------------------------------------ */

  function getSystemPrompt() {
    const custom = (state.settings.systemPrompt || '').trim();
    const base = DEFAULT_SYSTEM_PROMPT;
    return custom ? base + '\n\nExtra instructions from the user: ' + custom : base;
  }

  function modelTag() {
    const p = activeProvider();
    if (p === 'gemini') return state.settings.geminiModel || 'gemini-flash-latest';
    if (p === 'openrouter') return state.settings.openrouterModel || 'openrouter/free';
    if (p === 'server') return state.server.model || state.server.provider || 'server';
    return 'demo';
  }

  function makeError(message, status) {
    const err = new Error(message);
    err.friendly = true;
    if (status) err.status = status;
    return err;
  }

  async function httpError(res, provider) {
    let detail = '';
    try {
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        detail = (data && data.error && (data.error.message || data.error)) || data.message || '';
        if (typeof detail !== 'string') detail = JSON.stringify(detail);
      } catch (e) {
        detail = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      }
    } catch (e) {}
    detail = clampText(detail, 260);
    const status = res.status;

    if (status === 400) {
      if (/api key|api_key|credential/i.test(detail)) {
        return makeError(provider + ' rejected the API key. Open Settings and paste it again.', status);
      }
      return makeError('The request was rejected (' + provider + ', 400).' + (detail ? ' ' + detail : ''), status);
    }
    if (status === 401 || status === 403) {
      return makeError('Your ' + provider + ' API key was rejected. Open Settings and check that it is correct and active.', status);
    }
    if (status === 404) {
      return makeError(provider + ' could not find that model or endpoint (404).' + (detail ? ' ' + detail : ''), status);
    }
    if (status === 429) {
      if (/quota|billing|credit|insufficient/i.test(detail)) {
        return makeError(provider + ' says the quota or credits for this key are used up. Check your plan or try another model.', status);
      }
      return makeError('Rate limit reached on ' + provider + '. Wait a little and try again.', status);
    }
    if (status >= 500) {
      return makeError(
        provider + ' is having trouble right now (' + status + ').' + (detail ? ' ' + detail : ' Try again in a moment.'),
        status
      );
    }
    return makeError(provider + ' returned an error (' + status + ').' + (detail ? ' ' + detail : ''), status);
  }

  function friendlyError(err) {
    if (err && err.name === 'AbortError') return 'Stopped.';
    if (err && err.friendly) return err.message;
    if (err instanceof TypeError) {
      return "I couldn't reach the AI service. Check your internet connection and your API key. If you're using a browser key, the provider may be blocking requests from this page — try the Server AI mode or another browser.";
    }
    return 'Something went wrong: ' + clampText((err && err.message) || 'Unknown error', 300);
  }

  // Reads a Server-Sent Events stream (Gemini & OpenRouter style).
  async function readSSE(res, onData) {
    if (!res.body || !res.body.getReader) {
      // Very old browser: fall back to reading the whole body.
      const text = await res.text();
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          onData(JSON.parse(payload));
        } catch (e) {
          if (e && e.friendly) throw e;
        }
      }
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const handleLine = (line) => {
      line = line.replace(/\r$/, '');
      if (!line || line.startsWith(':')) return;
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let data;
      try {
        data = JSON.parse(payload);
      } catch (e) {
        return;
      }
      onData(data);
    };

    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
  }

  async function streamGemini(messages, system, onDelta, signal) {
    const key = (state.settings.geminiKey || '').trim();
    if (!key) throw makeError('Add your Gemini API key in Settings first.', 400);
    const model = ((state.settings.geminiModel || '').trim() || 'gemini-flash-latest').replace(/^models\//, '');
    const url =
      'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(model) +
      ':streamGenerateContent?alt=sse&key=' +
      encodeURIComponent(key);

    const contents = messages
      .filter((m) => m.content && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

    const body = {
      contents,
      generationConfig: { temperature: 0.8, maxOutputTokens: 8192 },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw await httpError(res, 'Gemini');

    await readSSE(res, (data) => {
      if (data && data.error) {
        throw makeError('Gemini error: ' + clampText(data.error.message || 'Unknown error', 260), data.error.code);
      }
      const candidate = data && data.candidates && data.candidates[0];
      if (!candidate) return;
      const parts = (candidate.content && candidate.content.parts) || [];
      let text = '';
      for (const part of parts) {
        if (typeof part.text === 'string' && !part.thought) text += part.text;
      }
      if (text) onDelta(text);
    });
  }

  async function streamOpenRouter(messages, system, onDelta, signal) {
    const key = (state.settings.openrouterKey || '').trim();
    if (!key) throw makeError('Add your OpenRouter API key in Settings first.', 400);
    const model = (state.settings.openrouterModel || '').trim() || 'openrouter/free';

    const chatMessages = [];
    if (system) chatMessages.push({ role: 'system', content: system });
    messages.forEach((m) => {
      if (m.content && (m.role === 'user' || m.role === 'assistant')) {
        chatMessages.push({ role: m.role, content: m.content });
      }
    });

    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + key,
      'X-Title': 'Nova AI Assistant',
    };
    if (/^https?:$/.test(window.location.protocol)) {
      headers['HTTP-Referer'] = window.location.origin;
    }

    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: chatMessages,
        stream: true,
        temperature: 0.8,
      }),
      signal,
    });
    if (!res.ok) throw await httpError(res, 'OpenRouter');

    await readSSE(res, (data) => {
      if (data && data.error) {
        throw makeError('OpenRouter error: ' + clampText(data.error.message || 'Unknown error', 260), data.error.code);
      }
      const choice = data && data.choices && data.choices[0];
      if (!choice) return;
      const delta = choice.delta || choice.message || {};
      const text = delta.content;
      if (typeof text === 'string' && text) onDelta(text);
    });
  }

  async function streamServer(messages, system, onDelta, signal) {
    const res = await fetch('api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/plain' },
      body: JSON.stringify({
        system: (state.settings.systemPrompt || '').trim(),
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      }),
      signal,
    });
    if (!res.ok) throw await httpError(res, 'Server AI');
    if (!res.body || !res.body.getReader) {
      onDelta(await res.text());
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value, { stream: true });
      if (text) onDelta(text);
    }
    const tail = decoder.decode();
    if (tail) onDelta(tail);
  }

  /* --- Demo mode: local sample replies, no network --- */

  function demoReply(prompt, custom) {
    const p = prompt.toLowerCase();
    let reply;

    if (/rainbow/.test(p)) {
      reply =
        "A rainbow happens when **sunlight meets tiny water drops** in the air after rain.\n\n" +
        "Here's the simple version:\n\n" +
        "1. Sunlight looks white, but it's really a mix of many colors.\n" +
        "2. When light enters a raindrop, it bends (this is called *refraction*).\n" +
        "3. Each color bends by a slightly different amount, so the colors spread apart.\n" +
        "4. The light bounces off the back of the drop and bends again as it comes out.\n\n" +
        "That's why you see a neat arc of colors: **red on the outside, violet on the inside**. You need the sun behind you and rain (or mist) in front of you to spot one. 🌈";
    } else if (/(poem|cat|café|cafe|coffee)/.test(p)) {
      reply =
        "## The Café Cat\n\n" +
        "*A short poem for a rainy Tuesday*\n\n" +
        "Whiskers twitch at the hissing steam,\n" +
        "a tabby curled in a warm daydream.\n" +
        "He guards the beans with a sleepy stare\n" +
        "and swats at customers' ankles fair.\n\n" +
        "He takes oat milk — *extra foam* —\n" +
        "then naps beside the biscuit dome.\n" +
        "The sign says \"Barista,\" the apron fits,\n" +
        "but mostly he supervises sits.\n\n" +
        "So order your latte, pull up a chair —\n" +
        "the best barista has fur everywhere. ☕🐾";
    } else if (/(palindrome|javascript|code|function|debug|bug|regex)/.test(p)) {
      reply =
        "Here's a clean JavaScript function that checks for a palindrome:\n\n" +
        "```js\n" +
        "function isPalindrome(text) {\n" +
        "  // Keep only letters and numbers, and make everything lowercase\n" +
        "  const clean = text.toLowerCase().replace(/[^a-z0-9]/g, '');\n" +
        "  // Compare with its reverse\n" +
        "  return clean === clean.split('').reverse().join('');\n" +
        "}\n\n" +
        "console.log(isPalindrome('Racecar'));        // true\n" +
        "console.log(isPalindrome('Never odd or even')); // true\n" +
        "console.log(isPalindrome('Hello'));          // false\n" +
        "```\n\n" +
        "**How it works:**\n\n" +
        "- `toLowerCase()` makes the check case-insensitive.\n" +
        "- The regex `[^a-z0-9]` removes spaces, commas and punctuation, so `\"Never odd or even\"` works.\n" +
        "- `split('')` turns the string into an array of characters, `reverse()` flips it, and `join('')` puts it back together.\n" +
        "- If the cleaned text matches its reverse, it's a palindrome.\n\n" +
        "> Tip: this takes O(n) time and O(n) memory, where n is the length of the string.";
    } else if (/(plan|week|routine|productive|schedule|priorit)/.test(p)) {
      reply =
        "## A simple, realistic week\n\n" +
        "### Your 3 priorities\n\n" +
        "1. **One big outcome** — the task that would make the week feel like a win.\n" +
        "2. **One maintenance task** — something that keeps life/work from piling up.\n" +
        "3. **One learning or health goal** — a small daily deposit into future-you.\n\n" +
        "### Daily routine\n\n" +
        "- **Morning (30 min):** review your top 3 for the day, then start the hardest one before opening messages.\n" +
        "- **Midday (5 min):** check what actually got done and pick the next small step.\n" +
        "- **Evening (10 min):** write tomorrow's top 3 and close open tabs.\n\n" +
        "### Weekly rhythm\n\n" +
        "- **Mon–Wed:** deep work on the big outcome in the first 90 minutes.\n" +
        "- **Thu:** maintenance, errands and admin batch.\n" +
        "- **Fri:** review the week, plan next week, and finish with something enjoyable.\n\n" +
        "Keep it light: a plan you follow at 70% beats a perfect plan you abandon on Tuesday. Want me to turn this into a checklist for a specific goal?";
    } else if (/^(hi|hello|hey|yo|sup|hola|good (morning|evening|afternoon))\b/.test(p)) {
      reply =
        "Hey! 👋 I'm **Nova**.\n\n" +
        "I can help you explain ideas, write and edit text, debug code, brainstorm, or make a plan. What are you working on?";
    } else if (/(who are you|what are you|your name|about you)/.test(p)) {
      reply =
        "I'm **Nova**, an AI assistant that lives in this web page.\n\n" +
        "- In **Demo mode**, my replies are pre-written samples so you can try the interface.\n" +
        "- Add a free **Google Gemini** or **OpenRouter** key (or turn on the site's **Server AI**) to get real, live answers.\n\n" +
        "Open **Settings** any time to switch modes, pick a model, or tell me how to behave.";
    } else {
      reply =
        "### Sample reply\n\n" +
        "You said: *\"" + clampText(prompt.replace(/\s+/g, ' '), 140) + "\"*\n\n" +
        "This is **Demo mode**, so I'm replying with a sample instead of a real AI answer. The interface, streaming, saving, markdown and themes all work — only the brain is a placeholder.\n\n" +
        "To get real answers:\n\n" +
        "1. Open **Settings** (bottom-left, or the button below).\n" +
        "2. Grab a free **Google Gemini** key at aistudio.google.com/apikey, or an **OpenRouter** key at openrouter.ai/keys.\n" +
        "3. Paste it in, hit **Save settings**, and ask again.\n\n" +
        "Here are a few things to try in the meantime:\n\n" +
        "- *Explain how rainbows form like I'm 10*\n" +
        "- *Write a poem about a café cat*\n" +
        "- *Show me a JavaScript palindrome checker*";
    }

    if (custom) {
      reply += "\n\n> Note: your custom instructions (*" + clampText(custom.replace(/\s+/g, ' '), 90) + "*) will apply once a real AI mode is connected.";
    }
    return reply;
  }

  async function streamDemo(messages, onDelta, signal) {
    const history = messages.filter((m) => m.content && (m.role === 'user' || m.role === 'assistant'));
    let lastUser = -1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].role === 'user') {
        lastUser = i;
        break;
      }
    }
    const prompt = lastUser >= 0 ? history[lastUser].content : '';
    const isFollowUp = history.slice(lastUser + 1).some((m) => m.role === 'assistant');
    let reply = demoReply(prompt, (state.settings.systemPrompt || '').trim());
    if (isFollowUp) {
      reply = reply + "\n\n---\n\n*This is still Demo mode — every reply is a sample until you connect a real AI provider in Settings.*";
    }

    const tokens = reply.match(/\S+\s*/g) || [reply];
    for (const token of tokens) {
      if (signal && signal.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      onDelta(token);
      await sleep(Math.min(42, 12 + token.length * 1.6));
    }
  }

  async function streamReply(messages, onDelta, signal) {
    const provider = activeProvider();
    if (provider === 'gemini') return streamGemini(messages, getSystemPrompt(), onDelta, signal);
    if (provider === 'openrouter') return streamOpenRouter(messages, getSystemPrompt(), onDelta, signal);
    if (provider === 'server') return streamServer(messages, getSystemPrompt(), onDelta, signal);
    return streamDemo(messages, onDelta, signal);
  }

  /* ------------------------------------------------------------------------
     Sending, stopping & regenerating
     ------------------------------------------------------------------------ */

  function setStreamingUI(on) {
    state.streaming = on;
    els.stopBtn.hidden = !on;
    els.sendBtn.hidden = on;
    updateSendState();
  }

  function updateSendState() {
    els.sendBtn.disabled = state.streaming || !els.input.value.trim();
  }

  async function startAssistantReply(chat) {
    // History = everything already in the chat (ends with the user's message)
    // plus earlier assistant turns. Errors are skipped.
    const history = chat.messages
      .filter((m) => !m.error && m.content && (m.role === 'user' || m.role === 'assistant'))
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role, content: m.content }));

    const placeholder = {
      id: uid(),
      role: 'assistant',
      content: '',
      time: Date.now(),
      model: modelTag(),
      streaming: true,
    };
    chat.messages.push(placeholder);
    chat.updatedAt = Date.now();

    const stickBefore = isNearBottom();
    renderMessages();
    if (stickBefore) scrollToBottom(true);
    state.streamEl = els.messages.querySelector('.msg[data-msg-id="' + placeholder.id + '"] .msg-content');
    paintStream(placeholder, true);

    const controller = new AbortController();
    state.abortController = controller;
    setStreamingUI(true);

    let raf = 0;
    const onDelta = (text) => {
      placeholder.content += text;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          const stick = isNearBottom();
          paintStream(placeholder, stick);
        });
      }
    };

    try {
      await streamReply(history, onDelta, controller.signal);
      if (!placeholder.content.trim()) {
        throw makeError("The model didn't return any text. Try again, or pick a different model in Settings.");
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (!placeholder.content.trim()) {
          chat.messages = chat.messages.filter((m) => m !== placeholder);
        }
      } else if (!placeholder.content.trim()) {
        placeholder.error = true;
        placeholder.content = friendlyError(err);
      } else {
        placeholder.content += '\n\n> ⚠ ' + friendlyError(err);
      }
    } finally {
      if (raf) cancelAnimationFrame(raf);
      delete placeholder.streaming;
      if (!placeholder.error) placeholder.time = Date.now();
      chat.updatedAt = Date.now();
      state.abortController = null;
      setStreamingUI(false);
      saveChats();
      const stick = isNearBottom() || controller.signal.aborted;
      renderSidebar();
      updateTopbar();
      renderMessages();
      if (stick) scrollToBottom(true);
      updateSendState();
      if (!isTouch()) els.input.focus();
    }
  }

  function isTouch() {
    return window.matchMedia && window.matchMedia('(hover: none)').matches;
  }

  function handleSend(text) {
    if (state.streaming) return;
    const raw = typeof text === 'string' ? text : els.input.value;
    const content = raw.replace(/\s+$/, '').replace(/^\s+/, '');
    if (!content) return;
    if (content.length > MAX_CHARS) {
      toast('Message is too long (max ' + MAX_CHARS + ' characters).');
      return;
    }

    let chat = currentChat();
    if (!chat) {
      chat = { id: uid(), title: makeTitle(content), createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
      state.chats.unshift(chat);
      state.chatId = chat.id;
      saveActive();
    }
    if (!chat.title || chat.title === 'New chat') chat.title = makeTitle(content);

    chat.messages.push({ id: uid(), role: 'user', content, time: Date.now() });
    chat.updatedAt = Date.now();

    els.input.value = '';
    autoResize();
    updateSendState();
    saveChats();
    renderSidebar();
    updateTopbar();
    renderMessages();
    scrollToBottom(true);
    startAssistantReply(chat);
  }

  function stopStreaming() {
    if (state.abortController) state.abortController.abort();
  }

  function regenerate() {
    if (state.streaming) return;
    const chat = currentChat();
    if (!chat) return;
    const msgs = chat.messages;
    let removed = false;
    while (msgs.length && msgs[msgs.length - 1].role === 'assistant') {
      msgs.pop();
      removed = true;
    }
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') {
      if (removed) saveChats();
      return;
    }
    chat.updatedAt = Date.now();
    saveChats();
    renderMessages();
    scrollToBottom(true);
    startAssistantReply(chat);
  }

  function autoResize() {
    const ta = els.input;
    ta.style.height = 'auto';
    const next = Math.min(ta.scrollHeight, 168);
    ta.style.height = Math.max(24, next) + 'px';
  }

  /* ------------------------------------------------------------------------
     Settings modal
     ------------------------------------------------------------------------ */

  function syncProviderPanes() {
    const checked = els.settingsForm.querySelector('input[name="provider"]:checked');
    const value = checked ? checked.value : 'demo';
    els.settingsModal.querySelectorAll('.settings-pane').forEach((pane) => {
      pane.hidden = pane.dataset.pane !== value;
    });
  }

  function populateDatalists() {
    els.geminiModels.innerHTML = GEMINI_MODELS.map((m) => '<option value="' + escapeHTML(m) + '"></option>').join('');
    els.openrouterModels.innerHTML = OPENROUTER_MODELS.map((m) => '<option value="' + escapeHTML(m) + '"></option>').join('');
  }

  function syncSettingsForm() {
    const s = state.settings;
    let provider = s.provider;
    if (provider === 'server' && !state.server) provider = 'demo';
    if (provider === 'gemini' && !s.geminiKey) provider = 'demo';
    if (provider === 'openrouter' && !s.openrouterKey) provider = 'demo';

    els.serverOption.hidden = !state.server;
    const radio = els.settingsForm.querySelector('input[name="provider"][value="' + provider + '"]');
    if (radio) radio.checked = true;

    els.geminiKey.value = s.geminiKey || '';
    els.geminiModel.value = s.geminiModel || '';
    els.openrouterKey.value = s.openrouterKey || '';
    els.openrouterModel.value = s.openrouterModel || '';
    els.systemPrompt.value = s.systemPrompt || '';

    // Always open with keys hidden again
    els.settingsForm.querySelectorAll('.reveal-btn').forEach((btn) => {
      btn.classList.remove('showing');
      btn.setAttribute('aria-label', 'Show API key');
      const input = $(btn.dataset.reveal);
      if (input) input.type = 'password';
    });

    if (state.server) {
      const provName = state.server.provider === 'gemini' ? 'Google Gemini' : state.server.provider === 'openrouter' ? 'OpenRouter' : state.server.provider;
      els.serverNote.textContent =
        'This site is connected to a secure AI proxy (' + provName +
        (state.server.model ? ' · ' + state.server.model : '') +
        '). Just start chatting — no key needed in this browser.';
    }

    syncProviderPanes();
  }

  function openSettings() {
    closeSidebar();
    populateDatalists();
    syncSettingsForm();
    els.settingsModal.hidden = false;
    setTimeout(() => {
      if (els.closeSettingsBtn) els.closeSettingsBtn.focus({ preventScroll: true });
    }, 30);
  }

  function closeSettings() {
    els.settingsModal.hidden = true;
  }

  function saveSettingsFromForm() {
    const checked = els.settingsForm.querySelector('input[name="provider"]:checked');
    const provider = checked ? checked.value : 'demo';
    const geminiKey = els.geminiKey.value.trim();
    const openrouterKey = els.openrouterKey.value.trim();
    const geminiModel = els.geminiModel.value.trim() || 'gemini-flash-latest';
    const openrouterModel = els.openrouterModel.value.trim() || 'openrouter/free';
    const systemPrompt = els.systemPrompt.value.trim().slice(0, 1000);

    if (provider === 'gemini' && !geminiKey) {
      toast('Paste your Gemini API key to use Gemini.');
      els.geminiKey.focus();
      return;
    }
    if (provider === 'openrouter' && !openrouterKey) {
      toast('Paste your OpenRouter API key to use OpenRouter.');
      els.openrouterKey.focus();
      return;
    }
    if (provider === 'server' && !state.server) {
      toast('Server AI is not connected on this site.');
      return;
    }

    state.settings.provider = provider;
    state.settings.geminiKey = geminiKey;
    state.settings.openrouterKey = openrouterKey;
    state.settings.geminiModel = geminiModel;
    state.settings.openrouterModel = openrouterModel;
    state.settings.systemPrompt = systemPrompt;
    saveSettings();

    refreshModeUI();
    closeSettings();
    toast('Settings saved — ' + modeLabelText());
  }

  function clearAllChats() {
    if (state.streaming) {
      toast('Stop the current reply first.');
      return;
    }
    if (!state.chats.length) {
      toast('No chats to delete.');
      return;
    }
    if (!window.confirm('Delete ALL chats and messages? This cannot be undone.')) return;
    state.chats = [];
    state.chatId = null;
    saveChats();
    saveActive();
    closeSettings();
    renderSidebar();
    updateTopbar();
    renderMessages();
    toast('All chats deleted');
  }

  /* ------------------------------------------------------------------------
     Server proxy detection
     ------------------------------------------------------------------------ */

  async function detectServer() {
    if (!/^https?:$/.test(window.location.protocol)) return;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      const res = await fetch('api/chat', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return;
      const ct = res.headers.get('content-type') || '';
      if (!/application\/json/i.test(ct)) return;
      const data = await res.json();
      if (data && data.ok === true && typeof data.provider === 'string' && data.provider) {
        state.server = { provider: data.provider, model: typeof data.model === 'string' ? data.model : '' };
      }
    } catch (e) {
      // No proxy on this host — browser keys + demo mode still work.
    }

    if (!state.server) return;
    els.serverOption.hidden = false;

    // First visit to a site with the proxy configured → use it straight away.
    let hasSaved = false;
    try {
      hasSaved = localStorage.getItem(SETTINGS_KEY) != null;
    } catch (e) {}
    if (!hasSaved) {
      state.settings.provider = 'server';
      saveSettings();
    }
    refreshModeUI();
  }

  /* ------------------------------------------------------------------------
     Event wiring
     ------------------------------------------------------------------------ */

  function bindEvents() {
    els.themeBtn.addEventListener('click', toggleTheme);

    els.menuBtn.addEventListener('click', openSidebar);
    els.sidebarClose.addEventListener('click', closeSidebar);
    els.sidebarScrim.addEventListener('click', closeSidebar);

    els.brandLink.addEventListener('click', (e) => {
      e.preventDefault();
      startNewChat();
    });
    els.newChatBtn.addEventListener('click', startNewChat);
    els.newChatTopBtn.addEventListener('click', startNewChat);
    els.openSettingsBtn.addEventListener('click', openSettings);

    // Sidebar: open / delete a chat
    els.chatList.addEventListener('click', (e) => {
      const del = e.target.closest('[data-delete-chat]');
      if (del) {
        const item = del.closest('.chat-item');
        if (item) deleteChat(item.dataset.chatId);
        return;
      }
      const open = e.target.closest('[data-open-chat]');
      if (open) {
        const item = open.closest('.chat-item');
        if (item) openChat(item.dataset.chatId);
      }
    });

    // Welcome suggestions + "Add a free API key"
    els.suggestions.addEventListener('click', (e) => {
      const btn = e.target.closest('.suggestion');
      if (!btn) return;
      if (state.streaming) {
        toast('Wait for the current reply to finish first.');
        return;
      }
      handleSend(btn.dataset.prompt || '');
    });
    els.welcome.addEventListener('click', (e) => {
      if (e.target.closest('#welcomeKeyBtn')) openSettings();
    });

    // Composer
    els.composer.addEventListener('submit', (e) => {
      e.preventDefault();
      handleSend();
    });
    els.input.addEventListener('input', () => {
      autoResize();
      updateSendState();
    });
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!state.streaming) handleSend();
      }
    });
    els.stopBtn.addEventListener('click', stopStreaming);

    // Message actions (copy, regenerate, copy code block)
    els.messages.addEventListener('click', async (e) => {
      const codeBtn = e.target.closest('[data-copy-code]');
      if (codeBtn) {
        const block = codeBtn.closest('.code-block');
        const codeEl = block ? block.querySelector('pre code') : null;
        if (!codeEl) return;
        const ok = await copyText(codeEl.textContent || '');
        if (ok) {
          const prev = codeBtn.textContent;
          codeBtn.textContent = 'Copied!';
          setTimeout(() => {
            if (codeBtn.isConnected) codeBtn.textContent = prev;
          }, 1400);
        } else {
          toast('Copy failed — select the text manually.');
        }
        return;
      }

      const actionBtn = e.target.closest('[data-action]');
      if (!actionBtn) return;
      const msgEl = actionBtn.closest('.msg');
      const chat = currentChat();
      const msg = chat && msgEl ? chat.messages.find((m) => m.id === msgEl.dataset.msgId) : null;
      if (!msg) return;

      if (actionBtn.dataset.action === 'copy') {
        const ok = await copyText(msg.content || '');
        if (ok) {
          const label = actionBtn.querySelector('span');
          if (label) {
            label.textContent = 'Copied';
            setTimeout(() => {
              if (label.isConnected) label.textContent = 'Copy';
            }, 1400);
          }
          toast('Copied to clipboard');
        } else {
          toast('Copy failed — select the text manually.');
        }
      } else if (actionBtn.dataset.action === 'regenerate') {
        regenerate();
      }
    });

    // Settings modal
    els.closeSettingsBtn.addEventListener('click', closeSettings);
    els.settingsModal.addEventListener('mousedown', (e) => {
      if (e.target === els.settingsModal) closeSettings();
    });
    els.settingsForm.addEventListener('change', (e) => {
      if (e.target && e.target.name === 'provider') syncProviderPanes();
    });
    els.settingsForm.addEventListener('click', (e) => {
      const btn = e.target.closest('.reveal-btn');
      if (!btn) return;
      const input = $(btn.dataset.reveal);
      if (!input) return;
      const showing = btn.classList.toggle('showing');
      input.type = showing ? 'text' : 'password';
      btn.setAttribute('aria-label', showing ? 'Hide API key' : 'Show API key');
    });
    els.settingsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      saveSettingsFromForm();
    });
    els.clearAllBtn.addEventListener('click', clearAllChats);

    // Keyboard shortcuts: Esc closes modal / drawer
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!els.settingsModal.hidden) {
        closeSettings();
      } else if (els.app.classList.contains('sidebar-open')) {
        closeSidebar();
        els.menuBtn.focus();
      }
    });

    // Keep chat scroll pinned to bottom when the window resizes.
    window.addEventListener('resize', () => {
      autoResize();
    });
  }

  /* ------------------------------------------------------------------------
     Boot
     ------------------------------------------------------------------------ */

  function init() {
    cacheEls();
    applyTheme();
    bindEvents();

    // If the saved chat disappeared, start fresh.
    if (state.chatId && !state.chats.some((c) => c.id === state.chatId)) {
      state.chatId = null;
      saveActive();
    }

    updateTopbar();
    renderSidebar();
    refreshModeUI();
    renderMessages();
    autoResize();
    updateSendState();
    if (!isTouch()) {
      try {
        els.input.focus({ preventScroll: true });
      } catch (e) {}
    }
    detectServer();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
