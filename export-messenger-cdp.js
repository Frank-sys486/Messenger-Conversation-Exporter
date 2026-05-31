#!/usr/bin/env node
'use strict';

const fs = process.getBuiltinModule('fs');
const path = process.getBuiltinModule('path');
const crypto = process.getBuiltinModule('crypto');

const DEFAULTS = {
  port: 9222,
  outDir: process.cwd(),
  staleLimit: 10,
  delayMs: 1300,
  scrollRatio: 0.82,
  maxScrolls: 0,
  download: true,
  targetIndex: 0,
  targetUrl: '',
  resetToLatest: true,
  keybinds: true,
  repairJson: '',
};

function usage() {
  return [
    'Usage: node export-messenger-cdp.js [options]',
    '',
    'Options:',
    '  Outputs: JSON, Markdown, HTML website, and asset folder',
    '  --port 9222                 Arc remote debugging port',
    '  --out-dir ./exports         Output directory',
    '  --base-name name            Output file base name',
    '  --target-index 0            Messenger tab index when multiple tabs are open',
    '  --target-url text           Pick Messenger tab whose URL contains text',
    '  --stale-limit 10            Stop after N scrolls with no new messages',
    '  --delay-ms 1300             Wait after each scroll',
    '  --scroll-ratio 0.82         Fraction of pane height to scroll upward',
    '  --max-scrolls 0             0 means no max',
    '  --no-download               Keep media URLs only',
    '  --no-reset                  Start from current scroll position',
    '  --no-keybinds               Disable terminal pause/stop keys',
    '  --repair-json file.json     Download missing assets for an existing export',
    '  --help                      Show this help',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {...DEFAULTS};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--port') {
      opts.port = Number(next());
    } else if (arg === '--out-dir') {
      opts.outDir = path.resolve(next());
    } else if (arg === '--base-name') {
      opts.baseName = safeSlug(next(), 'messenger-export');
    } else if (arg === '--target-index') {
      opts.targetIndex = Number(next());
    } else if (arg === '--target-url') {
      opts.targetUrl = next();
    } else if (arg === '--stale-limit') {
      opts.staleLimit = Number(next());
    } else if (arg === '--delay-ms') {
      opts.delayMs = Number(next());
    } else if (arg === '--scroll-ratio') {
      opts.scrollRatio = Number(next());
    } else if (arg === '--max-scrolls') {
      opts.maxScrolls = Number(next());
    } else if (arg === '--no-download') {
      opts.download = false;
    } else if (arg === '--no-reset') {
      opts.resetToLatest = false;
    } else if (arg === '--no-keybinds') {
      opts.keybinds = false;
    } else if (arg === '--repair-json') {
      opts.repairJson = path.resolve(next());
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!Number.isFinite(opts.port) || opts.port <= 0) throw new Error('Invalid --port');
  if (!Number.isFinite(opts.staleLimit) || opts.staleLimit < 1) throw new Error('Invalid --stale-limit');
  if (!Number.isFinite(opts.delayMs) || opts.delayMs < 0) throw new Error('Invalid --delay-ms');
  if (!Number.isFinite(opts.scrollRatio) || opts.scrollRatio <= 0) throw new Error('Invalid --scroll-ratio');
  if (!Number.isFinite(opts.targetIndex) || opts.targetIndex < 0) throw new Error('Invalid --target-index');
  if (!Number.isFinite(opts.maxScrolls) || opts.maxScrolls < 0) throw new Error('Invalid --max-scrolls');
  return opts;
}

function safeSlug(value, fallback) {
  const slug = String(value || '')
    .normalize('NFKD')
    .replace(/[^\w\s.-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .toLowerCase()
    .slice(0, 90);
  return slug || fallback;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createTerminalControls(enabled) {
  const controls = {
    paused: false,
    stopRequested: false,
    stopReason: '',
    cleanup() {},
    async waitIfPaused() {},
    async sleep(ms) {
      await sleep(ms);
    },
  };

  if (!enabled || !process.stdin.isTTY) return controls;

  const stdin = process.stdin;
  const previousRawMode = Boolean(stdin.isRaw);
  let cleaned = false;

  const requestStop = reason => {
    if (controls.stopRequested) return;
    controls.stopRequested = true;
    controls.stopReason = reason;
    controls.paused = false;
    console.log('\nstop requested; writing captured export after current step...');
  };

  const onData = chunk => {
    const input = String(chunk);
    for (const key of input) {
      const lower = key.toLowerCase();
      if (key === '\u0003') {
        requestStop('ctrl-c');
      } else if (lower === 'q' || lower === 's') {
        requestStop('key-stop');
      } else if (lower === 'p') {
        controls.paused = !controls.paused;
        console.log(controls.paused ? '\npaused; press p to resume or q to stop.' : '\nresumed.');
      }
    }
  };

  controls.waitIfPaused = async () => {
    while (controls.paused && !controls.stopRequested) {
      await sleep(200);
    }
  };

  controls.sleep = async ms => {
    const end = Date.now() + ms;
    while (Date.now() < end && !controls.stopRequested) {
      await controls.waitIfPaused();
      if (controls.stopRequested) break;
      await sleep(Math.min(200, Math.max(0, end - Date.now())));
    }
  };

  controls.cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    stdin.off('data', onData);
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(previousRawMode);
    if (!previousRawMode) stdin.pause();
  };

  stdin.setEncoding('utf8');
  if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', onData);
  process.once('exit', controls.cleanup);
  console.log('keys: p pause/resume, q stop/write, Ctrl+C stop/write');

  return controls;
}

async function connectCdp(opts) {
  const endpoint = `http://localhost:${opts.port}/json/list`;
  const response = await fetch(endpoint);
  if (!response.ok) {
    throw new Error(`CDP target list failed: HTTP ${response.status}`);
  }
  const targets = await response.json();
  const messengerPages = targets.filter(target => {
    if (target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
    const url = target.url || '';
    const isMessenger = /facebook\.com\/messages\/(?:e2ee\/)?t\//i.test(url)
      || /messenger\.com\/(?:e2ee\/)?t\//i.test(url)
      || /messenger\.com\/new/i.test(url);
    if (!isMessenger) return false;
    if (opts.targetUrl && !url.includes(opts.targetUrl)) return false;
    return true;
  });

  if (!messengerPages.length) {
    throw new Error('No opened Messenger thread found on Arc CDP target list');
  }
  if (!messengerPages[opts.targetIndex]) {
    throw new Error(`No Messenger target at --target-index ${opts.targetIndex}; found ${messengerPages.length}`);
  }

  const target = messengerPages[opts.targetIndex];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP WebSocket connection failed'));
  });

  let seq = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30000);
    const onMessage = event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id !== id) return;
      ws.removeEventListener('message', onMessage);
      clearTimeout(timer);
      if (message.error) {
        reject(new Error(`${method} failed: ${JSON.stringify(message.error)}`));
      } else {
        resolve(message.result);
      }
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({id, method, params}));
  });

  return {
    target,
    send,
    close: () => {
      try {
        ws.close();
      } catch {
        // Nothing useful to recover here.
      }
    },
  };
}

async function evaluate(send, expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.text || 'Runtime.evaluate exception';
    throw new Error(text);
  }
  return result.result ? result.result.value : undefined;
}

function pageExpression(action, params = {}) {
  return `(() => {
    const action = ${JSON.stringify(action)};
    const params = ${JSON.stringify(params)};

    const clean = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const rect = el => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        left: Math.round(r.left),
        right: Math.round(r.right),
      };
    };
    const visible = el => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return cs.display !== 'none'
        && cs.visibility !== 'hidden'
        && cs.opacity !== '0'
        && r.width > 0
        && r.height > 0
        && r.bottom > 0
        && r.top < innerHeight
        && r.right > 0
        && r.left < innerWidth;
    };
    const intersects = (a, b) => a.bottom > b.top && a.top < b.bottom && a.right > b.left && a.left < b.right;
    const attrs = (el, name) => clean(el && el.getAttribute && el.getAttribute(name));

    function findScroller() {
      const candidates = [...document.querySelectorAll('div, main, section')]
        .filter(el => {
          const r = el.getBoundingClientRect();
          return el.scrollHeight > el.clientHeight + 80
            && r.width > 300
            && r.height > 300
            && r.left > 220
            && r.right <= innerWidth + 20;
        })
        .map(el => {
          const text = clean((el.innerText || '').slice(0, 2500));
          const aria = attrs(el, 'aria-label');
          const r = el.getBoundingClientRect();
          let score = 0;
          if (attrs(el, 'role') === 'log') score += 90;
          if (/Messages in conversation/i.test(aria)) score += 120;
          if (/Message sent|deleted a message|Original message|You replied|bumped/i.test(text)) score += 70;
          if (/Unread message:|Group chat:/i.test(text)) score -= 80;
          if (r.left > 260) score += 10;
          score += Math.min(40, Math.round(r.height / 20));
          return {el, score};
        })
        .sort((a, b) => b.score - a.score);
      return candidates[0] && candidates[0].score > 0 ? candidates[0].el : null;
    }

    function parseAtLabel(label) {
      const cleaned = clean(label);
      if (!/^At /i.test(cleaned)) return null;
      const body = cleaned.replace(/^At\\s+/i, '');
      const parts = body.split(', ');
      if (parts.length < 3) return null;
      const date = parts.shift();
      const time = parts.shift();
      const rest = parts.join(', ');
      const colon = rest.indexOf(':');
      const sender = clean(colon >= 0 ? rest.slice(0, colon) : rest);
      const text = clean(colon >= 0 ? rest.slice(colon + 1) : '');
      return {
        timestampText: clean(date + ', ' + time),
        sender,
        text,
      };
    }

    function parseSentLabel(label) {
      const cleaned = clean(label);
      const match = cleaned.match(/^Enter, Message sent\\s+(.+?)\\s+by\\s+([^:]+)(?::\\s*(.*))?$/i);
      if (!match) return null;
      return {
        timestampText: clean(match[1]),
        sender: clean(match[2]),
        text: clean(match[3] || ''),
      };
    }

    function bestInfo(article) {
      const labels = [attrs(article, 'aria-label')];
      for (const el of article.querySelectorAll('[aria-label]')) {
        labels.push(attrs(el, 'aria-label'));
      }
      const at = labels.map(parseAtLabel).find(Boolean);
      if (at) return at;
      return labels.map(parseSentLabel).find(Boolean) || {timestampText: '', sender: '', text: ''};
    }

    function visibleTextNodes(root, bounds) {
      const nodes = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const text = clean(node.nodeValue);
          if (!text) return NodeFilter.FILTER_REJECT;
          const el = node.parentElement;
          if (!visible(el)) return NodeFilter.FILTER_REJECT;
          const r = el.getBoundingClientRect();
          if (!intersects(r, bounds)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let node;
      while ((node = walker.nextNode())) {
        const el = node.parentElement;
        const r = rect(el);
        nodes.push({text: clean(node.nodeValue), box: r});
      }
      return nodes.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    }

    function extractReply(article, mainText) {
      const text = clean(article.innerText || article.textContent || '');
      if (!/Original message:/i.test(text)) return null;
      const nodes = visibleTextNodes(article, article.getBoundingClientRect()).map(n => n.text);
      const idx = nodes.findIndex(t => /^Original message:/i.test(t));
      if (idx >= 0) {
        const inline = nodes[idx].replace(/^Original message:\\s*/i, '').trim();
        if (inline && inline !== mainText) return {text: inline};
        if (nodes[idx + 1] && nodes[idx + 1] !== mainText) return {text: nodes[idx + 1]};
      }
      const markerIndex = text.search(/Original message:/i);
      if (markerIndex >= 0) {
        let tail = clean(text.slice(markerIndex).replace(/^Original message:\\s*/i, ''));
        if (mainText) {
          const mainIndex = tail.lastIndexOf(mainText);
          if (mainIndex > 0) tail = tail.slice(0, mainIndex);
        }
        tail = clean(tail.replace(/Enter, Message sent.*$/i, ''));
        if (tail && tail !== mainText) return {text: tail};
      }
      return {text: ''};
    }

    function assetBoxInfo(el) {
      const r = rect(el);
      return {x: r.x, y: r.y, w: r.w, h: r.h};
    }

    function isUsefulImage(img) {
      const src = img.currentSrc || img.src || '';
      if (!src || /^data:/i.test(src)) return false;
      if (/static\\.xx\\.fbcdn\\.net\\/images\\/emoji\\.php/i.test(src)) return false;
      const b = img.getBoundingClientRect();
      const alt = clean(img.alt);
      if (b.width <= 48 && b.height <= 48 && alt) return false;
      if (b.width <= 32 && b.height <= 32) return false;
      return true;
    }

    function bestImageUrl(img) {
      const candidates = [];
      for (const part of String(img.srcset || '').split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const match = trimmed.match(/^(\\S+)(?:\\s+(\\d+(?:\\.\\d+)?)(w|x))?$/);
        if (!match) continue;
        const descriptor = match[3] === 'w' ? Number(match[2] || 0) : Number(match[2] || 1) * 10000;
        candidates.push({url: match[1], descriptor});
      }
      candidates.push({url: img.currentSrc || img.src || '', descriptor: 1});
      return candidates
        .filter(item => item.url && !/^data:/i.test(item.url))
        .sort((a, b) => b.descriptor - a.descriptor)[0].url;
    }

    function isUsefulLink(a) {
      const href = a.href || '';
      if (!href || /^javascript:/i.test(href)) return false;
      const label = clean(a.innerText || a.textContent || attrs(a, 'aria-label'));
      if (/Go to replied message|Message actions|Learn more about restricting/i.test(label)) return false;
      if (/facebook\\.com\\/help\\/messenger-app/i.test(href)) return false;
      if (/facebook\\.com\\/messages\\//i.test(href)) return false;
      return true;
    }

    function extractAssets(article, scrollerBox) {
      const assets = [];
      const links = [];
      const seen = new Set();
      for (const img of article.querySelectorAll('img')) {
        if (!visible(img) || !intersects(img.getBoundingClientRect(), scrollerBox)) continue;
        if (!isUsefulImage(img)) continue;
        const src = bestImageUrl(img);
        if (seen.has('image:' + src)) continue;
        seen.add('image:' + src);
        assets.push({
          kind: 'image',
          url: src,
          alt: clean(img.alt),
          box: assetBoxInfo(img),
        });
      }
      for (const media of article.querySelectorAll('video, audio, source')) {
        if (!visible(media) || !intersects(media.getBoundingClientRect(), scrollerBox)) continue;
        const src = media.currentSrc || media.src || '';
        if (!src || seen.has('media:' + src)) continue;
        seen.add('media:' + src);
        assets.push({
          kind: media.tagName.toLowerCase() === 'audio' ? 'audio' : 'video',
          url: src,
          type: attrs(media, 'type'),
          box: assetBoxInfo(media),
        });
      }
      for (const a of article.querySelectorAll('a[href]')) {
        if (!visible(a) || !intersects(a.getBoundingClientRect(), scrollerBox)) continue;
        if (!isUsefulLink(a)) continue;
        const href = a.href;
        const text = clean(a.innerText || a.textContent || attrs(a, 'aria-label'));
        if (seen.has('link:' + href + ':' + text)) continue;
        seen.add('link:' + href + ':' + text);
        links.push({text, href, box: assetBoxInfo(a)});
      }
      return {assets, links};
    }

    function extractReactions(article) {
      const reactions = [];
      const seen = new Set();
      for (const el of [article, ...article.querySelectorAll('[aria-label]')]) {
        const label = attrs(el, 'aria-label');
        if (!/reaction/i.test(label)) continue;
        const match = label.match(/(\\d+)\\s+reaction[s]?\\s+with\\s+([^;,.]+)/i);
        const count = match ? Number(match[1]) : null;
        const emoji = clean(match ? match[2] : '');
        const key = String(count || '') + '|' + emoji + '|' + label;
        if (seen.has(key)) continue;
        seen.add(key);
        reactions.push({count, emoji, label});
      }
      return reactions;
    }

    function messageKind(rawText, deleted) {
      if (deleted || /deleted a message/i.test(rawText)) return 'deleted';
      if (/\\bbumped\\b/i.test(rawText)) return 'bump';
      if (/(changed|set|updated).{0,80}\\btheme\\b|\\btheme\\b.{0,80}(changed|set|updated)/i.test(rawText)) return 'theme';
      if (/(changed|set|updated|removed).{0,80}\\b(emoji|nickname|color)\\b/i.test(rawText)) return 'system';
      return 'message';
    }

    function extractSystemEvents(scroller, scrollerRect) {
      const systemPattern = /(changed|set|updated|removed).{0,80}\\b(theme|emoji|nickname|color)\\b|\\b(theme|emoji|nickname|color)\\b.{0,80}(changed|set|updated|removed)/i;
      const seen = new Set();
      const events = [];
      for (const el of scroller.querySelectorAll('div, span')) {
        if (el.closest('[role="article"]')) continue;
        if (!visible(el) || !intersects(el.getBoundingClientRect(), scrollerRect)) continue;
        const text = clean(el.innerText || el.textContent || '');
        if (text.length < 4 || text.length > 260 || !systemPattern.test(text)) continue;
        const sameChild = [...el.children].some(child => clean(child.innerText || child.textContent || '') === text);
        if (sameChild) continue;
        if (seen.has(text)) continue;
        seen.add(text);
        const elRect = el.getBoundingClientRect();
        events.push({
          index: events.length,
          orderHint: 'visible_top_to_bottom',
          kind: /theme/i.test(text) ? 'theme' : 'system',
          sender: '',
          timestampText: '',
          text,
          rawText: text,
          reply: null,
          reactions: [],
          assets: [],
          links: [],
          box: rect(el),
          virtualTop: Math.round(scroller.scrollTop + elRect.top - scrollerRect.top),
        });
      }
      return events;
    }

    function extractVisible() {
      const scroller = findScroller();
      if (!scroller) return {ok: false, error: 'Message scroller not found'};
      const scrollerRect = scroller.getBoundingClientRect();
      const scrollerBox = rect(scroller);
      const articles = [...scroller.querySelectorAll('[role="article"]')]
        .filter(article => visible(article) && intersects(article.getBoundingClientRect(), scrollerRect));
      const messages = articles.map((article, index) => {
        const articleRect = article.getBoundingClientRect();
        const info = bestInfo(article);
        const rawText = clean(article.innerText || article.textContent || '');
        let text = clean(info.text);
        const deleted = /deleted a message/i.test(rawText) && !text;
        if (!text && deleted) text = clean(rawText.replace(/Enter, Message sent.*$/i, ''));
        if (!text) text = clean(rawText.replace(/Enter, Message sent.*$/i, ''));
        text = text.replace(/^\\d{1,2}\\/\\d{1,2}\\/\\d{4},\\s*\\d{1,2}:\\d{2}\\s*/, '').trim();
        const media = extractAssets(article, scrollerRect);
        const reactions = extractReactions(article);
        const virtualTop = Math.round(scroller.scrollTop + articleRect.top - scrollerRect.top);
        return {
          index,
          orderHint: 'visible_top_to_bottom',
          kind: messageKind(rawText, deleted),
          sender: info.sender,
          timestampText: info.timestampText,
          text,
          rawText,
          reply: extractReply(article, text),
          reactions,
          assets: media.assets,
          links: media.links,
          box: rect(article),
          virtualTop,
        };
      });
      messages.push(...extractSystemEvents(scroller, scrollerRect));

      const statusTexts = [];
      const pageText = clean(document.body.innerText || '');
      if (/You restricted\\s+[^.]+/i.test(pageText)) {
        const restricted = pageText.match(/You restricted\\s+[^\\n.]+(?:\\.\\s*They can't see when you're online or when you've read their messages\\.)?/i);
        if (restricted) statusTexts.push(clean(restricted[0]));
      }

      const log = document.querySelector('[role="log"][aria-label*="Messages in conversation"]');
      const conversationName = log
        ? clean(attrs(log, 'aria-label').replace(/^Messages in conversation with\\s*/i, ''))
        : clean((document.querySelector('h1, [role="main"] h2, [aria-level="1"]') || {}).innerText || document.title.replace(/^\\(\\d+\\)\\s*/, '').replace(/\\s*\\|\\s*Facebook$/i, ''));

      return {
        ok: true,
        title: document.title,
        url: location.href,
        conversationName,
        statuses: [...new Set(statusTexts)],
        scroller: {
          box: scrollerBox,
          scrollTop: Math.round(scroller.scrollTop),
          scrollHeight: Math.round(scroller.scrollHeight),
          clientHeight: Math.round(scroller.clientHeight),
        },
        messages,
      };
    }

    function scrollUp() {
      const scroller = findScroller();
      if (!scroller) return {ok: false, error: 'Message scroller not found'};
      const before = Math.round(scroller.scrollTop);
      const delta = Math.max(240, Math.round(scroller.clientHeight * params.scrollRatio));
      scroller.scrollTop = Math.max(0, scroller.scrollTop - delta);
      return {
        ok: true,
        before,
        after: Math.round(scroller.scrollTop),
        delta,
        scrollHeight: Math.round(scroller.scrollHeight),
        clientHeight: Math.round(scroller.clientHeight),
      };
    }

    function resetToLatest() {
      const scroller = findScroller();
      if (!scroller) return {ok: false, error: 'Message scroller not found'};
      scroller.scrollTop = scroller.scrollHeight;
      return {
        ok: true,
        scrollTop: Math.round(scroller.scrollTop),
        scrollHeight: Math.round(scroller.scrollHeight),
        clientHeight: Math.round(scroller.clientHeight),
      };
    }

    if (action === 'extract') return extractVisible();
    if (action === 'scrollUp') return scrollUp();
    if (action === 'resetToLatest') return resetToLatest();
    return {ok: false, error: 'Unknown action: ' + action};
  })()`;
}

function messageBase(message) {
  const assetPart = (message.assets || []).map(asset => asset.url).sort().join(',');
  const linkPart = (message.links || []).map(link => link.href).sort().join(',');
  const reactionPart = (message.reactions || []).map(reaction => `${reaction.count || ''}:${reaction.emoji || ''}:${reaction.label || ''}`).sort().join(',');
  return [
    message.kind || '',
    message.timestampText || '',
    message.sender || '',
    message.text || '',
    reactionPart,
    assetPart,
    linkPart,
  ].join('\u001f');
}

function shouldTreatSameBaseAsSeparate(message) {
  if (message.kind === 'deleted') return true;
  const text = (message.text || '').trim();
  return text.length > 0 && text.length < 8;
}

function addMessages(state, batch) {
  let added = 0;
  const newestFirst = [...batch.messages].sort((a, b) => b.virtualTop - a.virtualTop);
  for (const item of newestFirst) {
    const base = messageBase(item);
    const sameBase = state.seenByBase.get(base) || [];
    let duplicate = false;
    if (shouldTreatSameBaseAsSeparate(item)) {
      duplicate = sameBase.some(existing => Math.abs(existing.virtualTop - item.virtualTop) < 24);
    } else {
      duplicate = sameBase.length > 0;
    }
    if (duplicate) continue;

    const id = `msg-${String(state.messages.length + 1).padStart(6, '0')}`;
    const message = {
      id,
      order: state.messages.length + 1,
      kind: item.kind,
      timestampText: item.timestampText,
      sender: item.sender,
      text: item.text,
      reply: item.reply,
      reactions: item.reactions || [],
      assets: item.assets || [],
      links: item.links || [],
      source: {
        virtualTop: item.virtualTop,
        box: item.box,
        rawText: item.rawText,
      },
    };
    state.messages.push(message);
    sameBase.push({id, virtualTop: item.virtualTop});
    state.seenByBase.set(base, sameBase);
    added += 1;
  }
  return added;
}

function mergeStatuses(state, statuses) {
  for (const status of statuses || []) {
    if (status && !state.statuses.includes(status)) state.statuses.push(status);
  }
}

function collectAssets(messages) {
  const assets = [];
  const byUrl = new Map();
  const storeAsset = (message, asset) => {
    const key = asset.url || asset.href;
    if (!key) return null;
    let stored = byUrl.get(key);
    if (!stored) {
      stored = {
        id: `asset-${String(assets.length + 1).padStart(5, '0')}`,
        kind: asset.kind || 'attachment',
        url: key,
        alt: asset.alt || asset.text || '',
        type: asset.type || '',
        messages: [],
      };
      byUrl.set(key, stored);
      assets.push(stored);
    }
    if (!stored.messages.includes(message.id)) stored.messages.push(message.id);
    return stored;
  };

  for (const message of messages) {
    message.assets = (message.assets || []).map(asset => {
      const stored = storeAsset(message, asset);
      if (!stored) return asset;
      return {
        id: stored.id,
        kind: stored.kind,
        url: stored.url,
        alt: stored.alt,
        localPath: stored.localPath || '',
        download: stored.download || null,
      };
    });
    message.links = (message.links || []).map(link => {
      const asAsset = {
        kind: 'attachment',
        url: link.href,
        text: link.text || '',
      };
      const stored = looksDownloadable(asAsset) ? storeAsset(message, asAsset) : null;
      return stored ? {...link, assetId: stored.id, localPath: stored.localPath || ''} : link;
    });
  }
  return assets;
}

function looksDownloadable(asset) {
  if (asset.kind === 'image' || asset.kind === 'video' || asset.kind === 'audio') return true;
  return /(?:lookaside\\.fbsbx\\.com|cdn\\.fbsbx\\.com|scontent\\.[^/]+\\.fbcdn\\.net)/i.test(asset.url)
    || /\\.(?:jpe?g|png|gif|webp|avif|mp4|mov|m4v|webm|mp3|m4a|wav|aac|pdf|docx?|xlsx?|pptx?|zip|rar|7z)(?:[?#]|$)/i.test(asset.url);
}

function extensionFromContentType(contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/wav': '.wav',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  };
  return map[type] || '';
}

function extensionFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (/^\\.[a-z0-9]{2,8}$/i.test(ext)) return ext;
  } catch {
    return '';
  }
  return '';
}

async function downloadAssets(assets, assetDir, assetDirName, controls = null) {
  fs.mkdirSync(assetDir, {recursive: true});
  for (const asset of assets) {
    if (controls) {
      await controls.waitIfPaused();
    }
    if (!looksDownloadable(asset)) {
      asset.download = {ok: false, skipped: true, reason: 'not-downloadable-link'};
      continue;
    }
    if (/^blob:/i.test(asset.url)) {
      asset.download = {ok: false, skipped: true, reason: 'blob-url-not-downloaded'};
      continue;
    }
    if (asset.localPath && fs.existsSync(path.join(path.dirname(assetDir), asset.localPath))) {
      asset.download = asset.download && asset.download.ok ? asset.download : {ok: true, skipped: true, reason: 'already-downloaded'};
      continue;
    }
    try {
      console.log(`download asset ${asset.id} ${asset.kind}`);
      const response = await fetch(asset.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const contentType = response.headers.get('content-type') || '';
      const arrayBuffer = await response.arrayBuffer();
      const bytes = Buffer.from(arrayBuffer);
      const ext = extensionFromUrl(asset.url) || extensionFromContentType(contentType) || '.bin';
      const hash = crypto.createHash('sha256').update(asset.url).digest('hex').slice(0, 10);
      const filename = `${asset.id}-${hash}${ext}`;
      const destination = path.join(assetDir, filename);
      fs.writeFileSync(destination, bytes);
      asset.localPath = `${assetDirName}/${filename}`;
      asset.download = {
        ok: true,
        bytes: bytes.length,
        contentType,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      };
    } catch (error) {
      asset.download = {ok: false, error: String(error && error.message ? error.message : error)};
    }
  }
}

function attachDownloadedAssets(messages, assets) {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  for (const message of messages) {
    message.assets = (message.assets || []).map(asset => {
      const stored = byId.get(asset.id);
      if (!stored) return asset;
      return {
        id: stored.id,
        kind: stored.kind,
        url: stored.url,
        alt: stored.alt,
        localPath: stored.localPath || '',
        download: stored.download || null,
      };
    });
    message.links = (message.links || []).map(link => {
      if (!link.assetId) return link;
      const stored = byId.get(link.assetId);
      if (!stored) return link;
      return {
        ...link,
        localPath: stored.localPath || '',
        download: stored.download || null,
      };
    });
  }
}

function buildMarkdown(exportData) {
  const lines = [];
  for (const message of exportData.messages) {
    const stamp = message.timestampText || 'unknown time';
    const sender = message.sender || 'unknown sender';
    const text = message.text || (message.kind === 'deleted' ? '[deleted message]' : '[no text]');
    lines.push(`- [${escapeMarkdown(stamp)}] ${escapeMarkdown(sender)}: ${escapeMarkdown(text)}`);
    if (message.kind && message.kind !== 'message') {
      lines.push(`  - kind: ${escapeMarkdown(message.kind)}`);
    }
    if (message.reply && message.reply.text) {
      lines.push(`  - reply_to: ${escapeMarkdown(message.reply.text)}`);
    }
    for (const reaction of message.reactions || []) {
      const count = reaction.count ? `${reaction.count} ` : '';
      lines.push(`  - reaction: ${escapeMarkdown(count + (reaction.emoji || reaction.label || 'reaction'))}`);
    }
    for (const asset of message.assets || []) {
      const label = asset.alt ? `${asset.kind}: ${asset.alt}` : asset.kind;
      const target = asset.localPath || asset.url;
      if (asset.kind === 'image') {
        lines.push(`  - image: ${escapeMarkdown(asset.id || '')}`);
        lines.push(`    ${buildImageHtml(target, label, asset.url, 'message-image')}`);
      } else {
        lines.push(`  - asset: [${escapeMarkdown(label)}](${escapeMarkdownLink(target)})`);
      }
      if (asset.localPath && asset.url) lines.push(`    - source: ${escapeMarkdownLink(asset.url)}`);
      if (asset.download && asset.download.ok === false) lines.push(`    - download_error: ${escapeMarkdown(asset.download.error || asset.download.reason || 'unknown')}`);
    }
    for (const link of message.links || []) {
      const target = link.localPath || link.href;
      lines.push(`  - link: [${escapeMarkdown(link.text || link.href)}](${escapeMarkdownLink(target)})`);
      if (link.localPath && link.href) lines.push(`    - source: ${escapeMarkdownLink(link.href)}`);
      if (link.download && link.download.ok === false) lines.push(`    - download_error: ${escapeMarkdown(link.download.error || link.download.reason || 'unknown')}`);
    }
  }

  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('Export metadata');
  lines.push(`- conversation: ${escapeMarkdown(exportData.conversation.name || '')}`);
  lines.push(`- source_url: ${escapeMarkdownLink(exportData.source.url || '')}`);
  lines.push(`- exported_at: ${escapeMarkdown(exportData.exportedAt)}`);
  lines.push('- order: latest_first');
  if (exportData.conversation.statuses.length) {
    lines.push('- statuses:');
    for (const status of exportData.conversation.statuses) lines.push(`  - ${escapeMarkdown(status)}`);
  }
  return lines.join('\n') + '\n';
}

function escapeMarkdown(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function escapeMarkdownLink(value) {
  return String(value || '').replace(/\)/g, '%29').replace(/\s/g, '%20');
}

function escapeHtmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildImageHtml(src, alt, sourceUrl, className = '') {
  const fallback = sourceUrl && sourceUrl !== src ? sourceUrl : '';
  const fallbackAttrs = fallback
    ? ` data-source-url="${escapeHtmlAttr(fallback)}" onerror="this.onerror=null;this.src=this.dataset.sourceUrl"`
    : '';
  const classAttr = className ? ` class="${escapeHtmlAttr(className)}"` : '';
  return `<img${classAttr} src="${escapeHtmlAttr(src)}"${fallbackAttrs} alt="${escapeHtmlAttr(alt)}" loading="lazy" style="max-width: 640px; height: auto;">`;
}

function buildWebsite(exportData) {
  const conversation = exportData.conversation && exportData.conversation.name
    ? exportData.conversation.name
    : 'Messenger Export';
  const messages = [...(exportData.messages || [])].reverse();
  const countText = `${messages.length} messages`;
  const assetCount = exportData.counts && Number.isFinite(exportData.counts.downloadedAssets)
    ? `${exportData.counts.downloadedAssets}/${exportData.counts.assets || 0} assets saved`
    : '';
  const statuses = exportData.conversation && Array.isArray(exportData.conversation.statuses)
    ? exportData.conversation.statuses
    : [];
  const normalizeReplyText = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const textTargets = new Map();
  messages.forEach((message, index) => {
    const key = normalizeReplyText(message.text);
    if (!key) return;
    if (!textTargets.has(key)) textTargets.set(key, []);
    textTargets.get(key).push({id: message.id, index});
  });

  const messageHtml = messages.map((message, messageIndex) => {
    const sender = message.sender || 'Unknown';
    const isYou = /^you$/i.test(sender);
    const kind = message.kind || 'message';
    const reactions = message.reactions || [];
    const search = [
      sender,
      message.timestampText,
      message.text,
      message.reply && message.reply.text,
      ...reactions.map(reaction => reaction.emoji || reaction.label),
      ...(message.links || []).map(link => link.text || link.href),
      ...(message.assets || []).map(asset => asset.alt || asset.url),
    ].filter(Boolean).join(' ').toLowerCase();
    const assets = (message.assets || []).map(asset => renderWebsiteAsset(asset)).join('');
    const links = (message.links || []).map(link => {
      const target = link.localPath || link.href;
      return `<a class="attachment-link" href="${escapeHtmlAttr(target)}" target="_blank" rel="noreferrer">${escapeHtml(link.text || link.href || 'Attachment')}</a>`;
    }).join('');
    let reply = '';
    if (message.reply && message.reply.text) {
      const key = normalizeReplyText(message.reply.text);
      const candidates = textTargets.get(key) || [];
      const target = [...candidates].reverse().find(item => item.index < messageIndex)
        || candidates.find(item => item.id !== message.id);
      const href = target ? `#${escapeHtmlAttr(target.id)}` : '#';
      reply = `<a class="reply" href="${href}" data-reply-text="${escapeHtmlAttr(message.reply.text)}">Reply to: ${escapeHtml(message.reply.text)}</a>`;
    }
    const kindBadge = kind !== 'message' ? `<span class="kind">${escapeHtml(kind)}</span>` : '';
    const reactionHtml = reactions.length
      ? `<div class="reactions">${reactions.map(reaction => `<span title="${escapeHtmlAttr(reaction.label || '')}">${escapeHtml((reaction.emoji || 'reaction') + (reaction.count ? ` ${reaction.count}` : ''))}</span>`).join('')}</div>`
      : '';
    return [
      `<article id="${escapeHtmlAttr(message.id)}" class="message ${isYou ? 'outgoing' : 'incoming'}" tabindex="0" data-kind="${escapeHtmlAttr(kind)}" data-media="${(message.assets || []).length ? '1' : '0'}" data-search="${escapeHtmlAttr(search)}">`,
      '  <div class="message-stack">',
      `    ${reply}`,
      `    <div class="bubble">${escapeHtml(message.text || (kind === 'deleted' ? '[deleted message]' : '[no text]'))}</div>`,
      `    ${reactionHtml}`,
      `    ${assets ? `<div class="assets">${assets}</div>` : ''}`,
      `    ${links ? `<div class="links">${links}</div>` : ''}`,
      '  </div>',
      '  <div class="message-meta">',
      `    <span class="sender">${escapeHtml(sender)}</span>`,
      `    <time>${escapeHtml(message.timestampText || 'Unknown time')}</time>`,
      `    ${kindBadge}`,
      '  </div>',
      '</article>',
    ].join('\n');
  }).join('\n');

  const statusHtml = statuses.length
    ? `<section class="status">${statuses.map(status => `<span>${escapeHtml(status)}</span>`).join('')}</section>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(conversation)} - Messenger Export</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f4ef;
      --panel: #ffffff;
      --ink: #171717;
      --muted: #6a6258;
      --line: #ded8cf;
      --incoming: #ffffff;
      --outgoing: #1769d1;
      --outgoing-ink: #ffffff;
      --accent: #2f7d6d;
      --warn: #9a5b14;
      --shadow: 0 12px 34px rgba(35, 28, 18, 0.12);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: rgba(246, 244, 239, 0.92);
      backdrop-filter: blur(18px);
      border-bottom: 1px solid var(--line);
    }
    .header-inner {
      max-width: 1120px;
      margin: 0 auto;
      padding: 18px 20px 14px;
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 16px;
      align-items: center;
    }
    h1 {
      margin: 0;
      font-size: clamp(22px, 4vw, 34px);
      line-height: 1.05;
      letter-spacing: 0;
    }
    .stats {
      margin-top: 8px;
      color: var(--muted);
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
    }
    .tools {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    input, select, button {
      font: inherit;
      border: 1px solid var(--line);
      background: var(--panel);
      color: var(--ink);
      border-radius: 8px;
      padding: 9px 10px;
    }
    input { width: min(320px, 48vw); }
    button {
      cursor: pointer;
      min-width: 42px;
    }
    button.active {
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 700;
    }
    main {
      max-width: 1120px;
      margin: 0 auto;
      padding: 24px 20px 56px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) 260px;
      gap: 24px;
    }
    .conversation {
      display: flex;
      flex-direction: column;
      gap: 0;
    }
    .message {
      width: 100%;
      max-width: 100%;
      display: flex;
      align-items: center;
      gap: 8px;
      outline: none;
      position: relative;
      margin: 0;
      scroll-margin-top: 110px;
    }
    .message.incoming {
      justify-content: flex-start;
    }
    .message.outgoing {
      justify-content: flex-end;
    }
    .message-stack {
      max-width: min(720px, calc(100% - 220px));
      display: grid;
      gap: 0;
      justify-items: start;
    }
    .outgoing .message-stack {
      justify-items: end;
    }
    .message-meta {
      color: var(--muted);
      font-size: 12px;
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
      width: max-content;
      max-width: 210px;
      opacity: 0;
      transform: translateX(-4px);
      transition: opacity 140ms ease, transform 140ms ease;
      pointer-events: none;
    }
    .message:hover .message-meta,
    .message:focus-within .message-meta,
    .message:focus .message-meta {
      opacity: 1;
      transform: translateX(0);
      pointer-events: auto;
    }
    .sender { font-weight: 700; color: var(--ink); }
    .kind {
      color: var(--warn);
      border: 1px solid rgba(154, 91, 20, 0.28);
      padding: 1px 6px;
      border-radius: 999px;
    }
    .bubble {
      width: fit-content;
      max-width: 100%;
      background: var(--incoming);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 10px 12px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      box-shadow: 0 1px 0 rgba(0,0,0,0.04);
    }
    .outgoing .bubble {
      background: var(--outgoing);
      border-color: var(--outgoing);
      color: var(--outgoing-ink);
    }
    .reply {
      display: block;
      max-width: 520px;
      color: var(--muted);
      border-left: 3px solid var(--line);
      padding: 2px 0 2px 10px;
      margin-bottom: 2px;
      font-size: 13px;
      text-decoration: none;
      overflow-wrap: anywhere;
    }
    .reply:hover {
      color: var(--accent);
      border-left-color: var(--accent);
    }
    .message:target .bubble {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .reactions {
      display: flex;
      gap: 4px;
      align-items: center;
      margin-top: -10px;
      padding: 0 8px;
      z-index: 1;
    }
    .outgoing .reactions { justify-content: flex-end; }
    .reactions span {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--panel);
      border: 1px solid var(--line);
      box-shadow: 0 4px 14px rgba(35, 28, 18, 0.12);
      font-size: 13px;
    }
    .assets {
      display: grid;
      gap: 8px;
      justify-items: start;
    }
    .outgoing .assets { justify-items: end; }
    .image-card {
      display: block;
      width: min(420px, 100%);
      border-radius: 8px;
      overflow: hidden;
      border: 1px solid var(--line);
      background: #eee8de;
      box-shadow: var(--shadow);
    }
    .image-card img {
      display: block;
      width: 100%;
      height: auto;
      max-height: 520px;
      object-fit: contain;
    }
    .attachment-link {
      display: inline-flex;
      max-width: 100%;
      overflow-wrap: anywhere;
      color: var(--accent);
      background: rgba(47, 125, 109, 0.08);
      border: 1px solid rgba(47, 125, 109, 0.22);
      border-radius: 8px;
      padding: 8px 10px;
      text-decoration: none;
    }
    aside {
      position: sticky;
      top: 104px;
      align-self: start;
      display: grid;
      gap: 12px;
    }
    .panel {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 14px;
    }
    .panel h2 {
      margin: 0 0 10px;
      font-size: 14px;
      letter-spacing: 0;
    }
    .status {
      display: grid;
      gap: 8px;
      color: var(--muted);
      font-size: 13px;
    }
    .empty {
      display: none;
      padding: 28px;
      color: var(--muted);
      text-align: center;
      border: 1px dashed var(--line);
      border-radius: 8px;
      background: rgba(255,255,255,0.56);
    }
    .lightbox {
      position: fixed;
      inset: 0;
      display: none;
      place-items: center;
      background: rgba(18, 16, 14, 0.78);
      z-index: 100;
      padding: 24px;
    }
    .lightbox.open { display: grid; }
    .lightbox img {
      max-width: min(1100px, 96vw);
      max-height: 84vh;
      border-radius: 8px;
      background: #111;
      box-shadow: 0 20px 70px rgba(0,0,0,0.45);
    }
    .lightbox button {
      position: fixed;
      top: 20px;
      right: 20px;
      background: #fff;
    }
    @media (max-width: 860px) {
      .header-inner { grid-template-columns: 1fr; }
      .tools { justify-content: flex-start; }
      input { width: 100%; }
      main { grid-template-columns: 1fr; }
      aside { position: static; order: -1; }
      .message, .message.outgoing { max-width: 100%; justify-content: stretch; align-items: flex-start; }
      .message-stack { max-width: 100%; width: 100%; }
      .message-meta { display: none; }
      .bubble { width: auto; }
    }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div>
        <h1>${escapeHtml(conversation)}</h1>
        <div class="stats"><span>${escapeHtml(countText)}</span><span>${escapeHtml(assetCount)}</span><span>latest_first</span></div>
      </div>
      <div class="tools">
        <input id="search" type="search" placeholder="Search messages" autocomplete="off">
        <button type="button" data-filter="all" class="active">All</button>
        <button type="button" data-filter="media">Media</button>
        <button type="button" data-filter="deleted">Deleted</button>
        <select id="sort">
          <option value="latest" selected>Latest first</option>
          <option value="oldest">Oldest first</option>
        </select>
      </div>
    </div>
  </header>
  <main>
    <section>
      <div id="conversation" class="conversation">${messageHtml}</div>
      <div id="empty" class="empty">No matching messages.</div>
    </section>
    <aside>
      <div class="panel">
        <h2>Export</h2>
        <div>${escapeHtml(exportData.exportedAt || '')}</div>
        <div>${escapeHtml(exportData.source && exportData.source.url ? exportData.source.url : '')}</div>
      </div>
      ${statusHtml ? `<div class="panel"><h2>Status</h2>${statusHtml}</div>` : ''}
    </aside>
  </main>
  <div class="lightbox" id="lightbox" role="dialog" aria-label="Image preview">
    <button type="button" id="closeLightbox">Close</button>
    <img id="lightboxImage" alt="">
  </div>
  <script>
    const conversation = document.getElementById('conversation');
    const search = document.getElementById('search');
    const empty = document.getElementById('empty');
    const sort = document.getElementById('sort');
    let filter = 'all';
    function applyFilters() {
      const query = search.value.trim().toLowerCase();
      let shown = 0;
      for (const message of conversation.querySelectorAll('.message')) {
        const matchesQuery = !query || message.dataset.search.includes(query);
        const matchesFilter = filter === 'all'
          || (filter === 'media' && message.dataset.media === '1')
          || (filter === 'deleted' && message.dataset.kind === 'deleted');
        const visible = matchesQuery && matchesFilter;
        message.hidden = !visible;
        if (visible) shown += 1;
      }
      empty.style.display = shown ? 'none' : 'block';
    }
    search.addEventListener('input', applyFilters);
    for (const button of document.querySelectorAll('[data-filter]')) {
      button.addEventListener('click', () => {
        filter = button.dataset.filter;
        document.querySelectorAll('[data-filter]').forEach(item => item.classList.toggle('active', item === button));
        applyFilters();
      });
    }
    function applySortPosition() {
      if (sort.value === 'latest') {
        window.scrollTo({top: document.body.scrollHeight});
      } else {
        window.scrollTo({top: 0});
      }
    }
    sort.addEventListener('change', () => {
      applySortPosition();
      applyFilters();
    });
    window.addEventListener('load', applySortPosition);
    requestAnimationFrame(applySortPosition);
    document.addEventListener('click', event => {
      const reply = event.target.closest('.reply[href^="#msg-"]');
      if (!reply) return;
      const target = document.querySelector(reply.getAttribute('href'));
      if (!target) return;
      event.preventDefault();
      target.scrollIntoView({block: 'center', behavior: 'smooth'});
      target.focus({preventScroll: true});
      history.replaceState(null, '', reply.getAttribute('href'));
    });
    const lightbox = document.getElementById('lightbox');
    const lightboxImage = document.getElementById('lightboxImage');
    document.addEventListener('click', event => {
      const img = event.target.closest('.image-card img');
      if (!img) return;
      event.preventDefault();
      lightboxImage.src = img.currentSrc || img.src;
      lightboxImage.alt = img.alt || '';
      lightbox.classList.add('open');
    });
    document.getElementById('closeLightbox').addEventListener('click', () => lightbox.classList.remove('open'));
    lightbox.addEventListener('click', event => {
      if (event.target === lightbox) lightbox.classList.remove('open');
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') lightbox.classList.remove('open');
    });
  </script>
</body>
</html>`;
}

function renderWebsiteAsset(asset) {
  const label = asset.alt ? `${asset.kind}: ${asset.alt}` : asset.kind || 'asset';
  const target = asset.localPath || asset.url;
  if (asset.kind === 'image') {
    const href = asset.localPath || asset.url;
    return `<a class="image-card" href="${escapeHtmlAttr(href)}" target="_blank" rel="noreferrer">${buildImageHtml(target, label, asset.url, '')}</a>`;
  }
  return `<a class="attachment-link" href="${escapeHtmlAttr(target)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`;
}

function writeOutputs(exportData, outDir, baseName) {
  fs.mkdirSync(outDir, {recursive: true});
  const jsonPath = path.join(outDir, `${baseName}.json`);
  const mdPath = path.join(outDir, `${baseName}.md`);
  const htmlPath = path.join(outDir, `${baseName}.html`);
  fs.writeFileSync(jsonPath, JSON.stringify(exportData, null, 2) + '\n');
  fs.writeFileSync(mdPath, buildMarkdown(exportData));
  fs.writeFileSync(htmlPath, buildWebsite(exportData));
  return {jsonPath, mdPath, htmlPath};
}

function timestampSlug(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function refreshCounts(exportData, assets) {
  exportData.counts = {
    ...(exportData.counts || {}),
    messages: (exportData.messages || []).length,
    assets: assets.length,
    downloadedAssets: assets.filter(asset => asset.download && asset.download.ok).length,
  };
  exportData.diagnostics = {
    ...(exportData.diagnostics || {}),
    assetDownloads: assets,
  };
}

async function repairExistingExport(opts, controls) {
  const jsonPath = opts.repairJson;
  if (!fs.existsSync(jsonPath)) throw new Error(`Repair JSON not found: ${jsonPath}`);

  const outDir = path.dirname(jsonPath);
  const baseName = path.basename(jsonPath, '.json');
  const assetDirName = `${baseName}-assets`;
  const assetDir = path.join(outDir, assetDirName);
  const exportData = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  if (!Array.isArray(exportData.messages)) throw new Error('Repair JSON has no messages array');

  let assets = exportData.diagnostics && Array.isArray(exportData.diagnostics.assetDownloads)
    ? exportData.diagnostics.assetDownloads
    : [];
  if (!assets.length) assets = collectAssets(exportData.messages);

  if (opts.download && assets.length) {
    await downloadAssets(assets, assetDir, assetDirName, controls);
    attachDownloadedAssets(exportData.messages, assets);
  }

  exportData.repairedAt = new Date().toISOString();
  exportData.options = {
    ...(exportData.options || {}),
    repairJson: true,
    download: opts.download,
  };
  refreshCounts(exportData, assets);

  const output = writeOutputs(exportData, outDir, baseName);
  console.log(`json=${output.jsonPath}`);
  console.log(`md=${output.mdPath}`);
  console.log(`html=${output.htmlPath}`);
  if (assets.length) console.log(`assets=${assetDir}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }

  const controls = createTerminalControls(opts.keybinds);
  if (opts.repairJson) {
    try {
      await repairExistingExport(opts, controls);
    } finally {
      controls.cleanup();
    }
    return;
  }

  let cdp = null;
  const state = {
    messages: [],
    seenByBase: new Map(),
    statuses: [],
    batches: [],
  };
  let firstBatch = null;
  let stale = 0;
  let scrolls = 0;
  let stopReason = 'unknown';
  try {
    cdp = await connectCdp(opts);
    if (opts.resetToLatest) {
      const reset = await evaluate(cdp.send, pageExpression('resetToLatest'));
      if (!reset || !reset.ok) throw new Error(reset && reset.error ? reset.error : 'Failed to reset to latest');
      await controls.sleep(opts.delayMs);
    }

    while (stale < opts.staleLimit) {
      await controls.waitIfPaused();
      if (controls.stopRequested) break;

      const batch = await evaluate(cdp.send, pageExpression('extract'));
      if (!batch || !batch.ok) throw new Error(batch && batch.error ? batch.error : 'Extract failed');
      if (!firstBatch) firstBatch = batch;
      mergeStatuses(state, batch.statuses);
      const added = addMessages(state, batch);
      state.batches.push({
        scrolls,
        added,
        visibleMessages: batch.messages.length,
        scrollTop: batch.scroller.scrollTop,
        scrollHeight: batch.scroller.scrollHeight,
      });
      console.log(`batch=${scrolls} added=${added} total=${state.messages.length} top=${batch.scroller.scrollTop} stale=${stale}`);

      if (scrolls > 0) {
        stale = added === 0 ? stale + 1 : 0;
      }
      if (controls.stopRequested) break;
      if (opts.maxScrolls && scrolls >= opts.maxScrolls) break;

      await controls.waitIfPaused();
      if (controls.stopRequested) break;

      const scrollResult = await evaluate(cdp.send, pageExpression('scrollUp', {scrollRatio: opts.scrollRatio}));
      if (!scrollResult || !scrollResult.ok) throw new Error(scrollResult && scrollResult.error ? scrollResult.error : 'Scroll failed');
      scrolls += 1;
      await controls.sleep(opts.delayMs);
    }
  } finally {
    if (cdp) cdp.close();
  }

  if (controls.stopRequested) {
    stopReason = controls.stopReason || 'user_stop';
  } else if (opts.maxScrolls && scrolls >= opts.maxScrolls) {
    stopReason = 'max_scrolls';
  } else if (stale >= opts.staleLimit) {
    stopReason = 'stale_limit';
  } else {
    stopReason = 'completed';
  }
  console.log(`stop reason=${stopReason}`);

  if (!firstBatch) throw new Error('No messages captured');

  const conversationSlug = safeSlug(firstBatch.conversationName || cdp.target.title || 'messenger-export', 'messenger-export');
  const baseName = opts.baseName || `${conversationSlug}-messenger-export-${timestampSlug()}`;
  const assetDirName = `${baseName}-assets`;
  const assetDir = path.join(opts.outDir, assetDirName);
  const assets = collectAssets(state.messages);
  if (opts.download && assets.length) {
    await downloadAssets(assets, assetDir, assetDirName, controls);
    attachDownloadedAssets(state.messages, assets);
  }

  const exportData = {
    schemaVersion: 1,
    generator: 'export-messenger-cdp.js',
    exportedAt: new Date().toISOString(),
    order: 'latest_first',
    source: {
      title: firstBatch.title || cdp.target.title || '',
      url: firstBatch.url || cdp.target.url || '',
      targetId: cdp.target.id || '',
    },
    conversation: {
      name: firstBatch.conversationName || '',
      statuses: state.statuses,
    },
    counts: {
      messages: state.messages.length,
      assets: assets.length,
      downloadedAssets: assets.filter(asset => asset.download && asset.download.ok).length,
      batches: state.batches.length,
    },
    options: {
      staleLimit: opts.staleLimit,
      delayMs: opts.delayMs,
      scrollRatio: opts.scrollRatio,
      resetToLatest: opts.resetToLatest,
      download: opts.download,
      keybinds: opts.keybinds && process.stdin.isTTY,
      stopRequested: controls.stopRequested,
      stopReason,
    },
    diagnostics: {
      stop: {
        reason: stopReason,
        stale,
        staleLimit: opts.staleLimit,
        scrolls,
        maxScrolls: opts.maxScrolls,
      },
      batches: state.batches,
      assetDownloads: assets,
    },
    messages: state.messages,
  };

  const output = writeOutputs(exportData, opts.outDir, baseName);
  console.log(`json=${output.jsonPath}`);
  console.log(`md=${output.mdPath}`);
  console.log(`html=${output.htmlPath}`);
  if (assets.length) console.log(`assets=${assetDir}`);
  controls.cleanup();
}

main().catch(error => {
  console.error('stop reason=error');
  console.error(String(error && error.stack ? error.stack : error));
  process.exit(1);
});
