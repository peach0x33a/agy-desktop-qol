import {
  DEFAULT_CONFIG,
  ESC_CANCEL_VERSION,
  I18N,
  PREFERRED_STATS_PORT,
  STATS_BAR_VERSION,
  UI_STYLE_ID,
  UI_STYLE_VERSION,
  WALLPAPER_STYLE_ID,
  getCdpPort,
  normalizeConfig,
  normalizeOpacity,
  normalizeStatsBarItems,
  t,
} from './config.mjs';
import { ensureCDPReady, evalOverCDP, isInjectablePage } from './cdp.mjs';
import { getStatsToken, resolveStatsPort } from './stats-server.mjs';
import { computeConversationStats } from './transcript.mjs';
import { resolveWallpaperBgUrl } from './wallpaper.mjs';

export function buildInjectJS(id, cssText, version = null) {
  const escaped = JSON.stringify(cssText);
  const versionStmt =
    version != null ? `el.dataset.agyVersion = ${JSON.stringify(String(version))};` : '';
  return `(() => {
    const id = ${JSON.stringify(id)};
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('style');
      el.id = id;
      document.head.appendChild(el);
    }
    el.textContent = ${escaped};
    ${versionStmt}
    return 'ok';
  })()`;
}

export function buildRemoveJS(id) {
  return `(() => {
    const el = document.getElementById(${JSON.stringify(id)});
    if (el) el.remove();
    return 'removed';
  })()`;
}

export function buildStatsBarInjectJS(
  lang = 'zh',
  clickTarget = '',
  statsBarItems = DEFAULT_CONFIG.statsBarItems,
  statsPort = PREFERRED_STATS_PORT,
  statsToken = getStatsToken()
) {
  const L = JSON.stringify(I18N[lang === 'en' ? 'en' : 'zh'].bar);
  const CLICK_TARGET = JSON.stringify(String(clickTarget || '').trim());
  const ITEMS = JSON.stringify(normalizeStatsBarItems(statsBarItems));
  const PORT = Number(statsPort) || PREFERRED_STATS_PORT;
  const TOKEN = JSON.stringify(String(statsToken || ''));
  return `(() => {
    const L = ${L};
    const CLICK_TARGET = ${CLICK_TARGET};
    const ITEMS = ${ITEMS};
    const STATS_PORT = ${PORT};
    const STATS_TOKEN = ${TOKEN};
    if (window.__agyStatsTimer) clearInterval(window.__agyStatsTimer);
    window.__agyStatsPort = STATS_PORT;
    window.__agyStatsVersion = ${STATS_BAR_VERSION};
    const old = document.getElementById('agy-stats-bar');
    if (old) old.remove();

    const formatTok = (n) => {
      const val = Number(n || 0);
      if (val >= 1000000) return (val / 1000000).toFixed(1) + 'M';
      if (val >= 1000) return Math.round(val / 1000) + 'K';
      return String(val);
    };

    const formatDuration = (sec) => {
      const val = Number(sec || 0);
      if (!val) return '0 ' + L.sec;
      const m = Math.floor(val / 60);
      const s = val % 60;
      return m > 0 ? m + ' ' + L.min + ' ' + s + ' ' + L.sec : s + ' ' + L.sec;
    };

    const formatTtft = (ms) => {
      const val = Number(ms || 0);
      if (!(val > 0)) return '--';
      if (val < 1000) return Math.round(val) + 'ms';
      if (val < 100000) return (val / 1000).toFixed(1) + 's';
      return Math.round(val / 1000) + 's';
    };

    const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const formatLiveBadge = (live) => {
      if (!live || live.phase === 'idle') {
        return {
          color: 'var(--muted-foreground, light-dark(#64748b, rgba(255,255,255,0.52)))',
          dot: 'light-dark(rgba(10,10,12,0.32), rgba(255,255,255,0.32))',
          barText: L.phaseIdle,
          popText: L.phaseIdle,
          detail: '',
          idle: true,
        };
      }
      const el = live.elapsedSec != null ? ' · ' + live.elapsedSec + 's' : '';
      if (live.phase === 'retry' || live.phase === 'error') {
        const barLabel = live.noCapacity ? L.noCapacity : (live.phase === 'retry' ? L.phaseRetry : L.phaseError);
        const tag = live.noCapacity ? L.noCapacity : (live.code ? 'HTTP ' + live.code : L.phaseError);
        const att = live.attempt ? ' #' + live.attempt : '';
        const wait = live.retryIn ? ' (' + live.retryIn + ' ' + L.retryIn + ')' : '';
        return {
          color: 'light-dark(#dc2626, #f87171)',
          dot: 'light-dark(#dc2626, #f87171)',
          barText: barLabel,
          popText: tag + att + wait,
          detail: live.detail || '',
          idle: false,
        };
      }
      if (live.phase === 'monitor') {
        return {
          color: 'light-dark(#7c3aed, #c084fc)',
          dot: 'light-dark(#7c3aed, #c084fc)',
          barText: L.phaseMonitor,
          popText: L.phaseMonitor + el,
          detail: live.detail || '',
          idle: false,
        };
      }
      if (live.phase === 'tool') {
        return {
          color: 'light-dark(#b45309, #fbbf24)',
          dot: 'light-dark(#b45309, #fbbf24)',
          barText: L.phaseTool,
          popText: L.phaseTool + el,
          detail: (live.tools || []).join(', '),
          idle: false,
        };
      }
      if (live.phase === 'streaming') {
        return {
          color: 'light-dark(#059669, #34d399)',
          dot: 'light-dark(#059669, #34d399)',
          barText: L.phaseStreaming,
          popText: L.phaseStreaming + el,
          detail: '',
          idle: false,
        };
      }
      return {
        color: 'light-dark(#2563eb, #60a5fa)',
        dot: 'light-dark(#2563eb, #60a5fa)',
        barText: L.phaseWaiting,
        popText: L.phaseWaiting + el,
        detail: '',
        idle: false,
      };
    };

    const ensureBar = () => {
      const allComposers = [...document.querySelectorAll('.surface-composer')];
      const composer =
        allComposers.find((el) => !el.closest('[data-testid="aux-pane-floating-composer-host"]')) ||
        allComposers[0] ||
        null;
      if (!composer || !composer.parentElement) return null;
      let bar = document.getElementById('agy-stats-bar');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'agy-stats-bar';
        bar.style.cssText = 'position:relative;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:12px;padding:6px 10px 2px;font-size:12px;color:var(--muted-foreground,light-dark(#52525b,rgba(255,255,255,0.62)));user-select:none;font-family:system-ui,-apple-system,sans-serif;cursor:default;';

        const popWrap = document.createElement('div');
        popWrap.id = 'agy-stats-popover-wrap';
        popWrap.style.cssText = 'display:none;position:absolute;bottom:100%;left:50%;transform:translateX(-50%);padding-bottom:10px;z-index:100000;pointer-events:auto;';

        const pop = document.createElement('div');
        pop.id = 'agy-stats-popover';
        pop.style.cssText = 'width:280px;padding:12px 14px;border-radius:12px;background:var(--card,light-dark(rgba(255,255,255,0.96),rgba(28,28,34,0.96)));border:1px solid var(--card-border,light-dark(rgba(10,10,12,0.12),rgba(255,255,255,0.12)));box-shadow:light-dark(0 8px 28px rgba(10,10,12,0.12),0 8px 28px rgba(0,0,0,0.45));backdrop-filter:blur(12px);color:var(--foreground,light-dark(#0a0a0c,rgba(255,255,255,0.88)));font-size:12px;user-select:text;cursor:auto;';
        popWrap.appendChild(pop);
        bar.appendChild(popWrap);

        let hideTimer = null;
        const showPop = () => {
          if (!pop.dataset.lastHtml) return;
          if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
          popWrap.style.display = 'block';
        };
        const scheduleHide = () => {
          if (hideTimer) clearTimeout(hideTimer);
          hideTimer = setTimeout(() => { popWrap.style.display = 'none'; }, 250);
        };
        bar.addEventListener('mouseenter', showPop);
        bar.addEventListener('mouseleave', scheduleHide);
        popWrap.addEventListener('mouseenter', showPop);
        popWrap.addEventListener('mouseleave', scheduleHide);

        composer.parentElement.appendChild(bar);
      } else if (!composer.parentElement.contains(bar)) {
        composer.parentElement.appendChild(bar);
      }
      return bar;
    };

    const ensureSummary = (bar) => {
      let summary = document.getElementById('agy-stats-summary');
      if (!summary) {
        summary = document.createElement('div');
        summary.id = 'agy-stats-summary';
        summary.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;justify-content:center;gap:12px;';
        bar.appendChild(summary);
      }
      return summary;
    };

    const setPlainStatus = (bar, text) => {
      const summary = ensureSummary(bar);
      summary.onclick = null;
      summary.style.cursor = 'default';
      summary.title = '';
      if (summary.dataset.lastHtml !== text) {
        summary.dataset.lastHtml = text;
        summary.textContent = text;
      }
      const pop = document.getElementById('agy-stats-popover');
      if (pop && pop.dataset.lastHtml) {
        pop.dataset.lastHtml = '';
        pop.innerHTML = '';
      }
      const popWrap = document.getElementById('agy-stats-popover-wrap');
      if (popWrap) popWrap.style.display = 'none';
    };

    const renderData = (bar, d, convId) => {
      const turns = Number(d.turns || 0);
      const steps = Number(d.steps || 0);
      const totalTokens = Number(d.totalTokens || 0);
      const outputTokens = Number(d.outputTokens || 0);
      const cacheHitRate = Number(d.cacheHitRate || 0);
      const pct = Number(d.contextPct || 0);
      const r = 5;
      const c = 2 * Math.PI * r;
      const offset = c - (pct / 100) * c;
      const ringSvg =
        '<svg width="14" height="14" viewBox="0 0 14 14" style="transform:rotate(-90deg);flex-shrink:0;">' +
        '<circle cx="7" cy="7" r="' + r + '" fill="none" stroke="light-dark(rgba(10,10,12,0.16), rgba(255,255,255,0.18))" stroke-width="2"/>' +
        '<circle cx="7" cy="7" r="' + r + '" fill="none" stroke="light-dark(rgba(10,10,12,0.72), rgba(255,255,255,0.78))" stroke-width="2" stroke-dasharray="' + c.toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '" stroke-linecap="round"/>' +
        '</svg>';
      const gaugeSvg =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.85;">' +
        '<path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>';
      const zapSvg =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.85;">' +
        '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';
      const dbSvg =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.85;">' +
        '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>';
      const liveBadge = formatLiveBadge(d.live);
      const pop = document.getElementById('agy-stats-popover');
      if (pop) {
        const row = (k, v) =>
          '<div style="display:flex;justify-content:space-between;align-items:center;padding:3px 0;">' +
          '<span style="color:var(--muted-foreground,light-dark(#52525b,rgba(255,255,255,0.62)));">' + k + '</span>' +
          '<span style="font-variant-numeric:tabular-nums;">' + v + '</span></div>';
        let liveHtml = '';
        if (liveBadge) {
          const isErr = d.live && (d.live.phase === 'retry' || d.live.phase === 'error');
          const detailText = liveBadge.detail || '';
          const detailColor = isErr ? 'light-dark(#dc2626,rgba(248,113,113,0.9))' : 'var(--muted-foreground,light-dark(#52525b,rgba(255,255,255,0.65)))';
          const detailLine = detailText
            ? '<div style="margin-top:5px;font-size:11px;line-height:1.4;color:' + detailColor + ';word-break:break-word;">' + esc(detailText) + '</div>'
            : '';
          liveHtml =
            '<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border,light-dark(rgba(10,10,12,0.1),rgba(255,255,255,0.1)));">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
            '<span style="color:var(--muted-foreground,light-dark(#52525b,rgba(255,255,255,0.62)));flex-shrink:0;">' + L.liveTitle + '</span>' +
            '<span style="color:' + liveBadge.color + ';font-weight:500;text-align:right;">' + esc(liveBadge.popText) + '</span></div>' +
            detailLine + '</div>';
        }
        const cacheRateText =
          steps > 1 && d.lastCacheHitRate != null
            ? cacheHitRate + '% (' + L.lastTurn + ' ' + Number(d.lastCacheHitRate || 0) + '%)'
            : cacheHitRate + '%';
        const nextPopHtml =
          '<div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:8px;margin-bottom:6px;border-bottom:1px solid var(--border,light-dark(rgba(10,10,12,0.1),rgba(255,255,255,0.1)));font-weight:600;">' +
          '<span style="display:inline-flex;align-items:center;gap:6px;">' + gaugeSvg + L.popTitle + '</span><span>' + turns + ' ' + L.turns + ' ' + steps + ' ' + L.steps + '</span></div>' +
          row(L.modelTime, formatDuration(d.modelSeconds)) +
          row(L.tps, (d.tps || '--') + ' tok/s') +
          row(L.ttftLast, formatTtft(d.lastTtftMs)) +
          row(L.ttftAvg, formatTtft(d.avgTtftMs)) +
          row(L.outTok, formatTok(outputTokens)) +
          row(L.totTok, formatTok(totalTokens)) +
          row(L.cacheRate, cacheRateText) +
          row(L.ctxUsage, formatTok(d.lastContextTokens || 0) + ' / ' + formatTok(d.maxContext || 512000) + ' (' + pct + '%)') +
          liveHtml;
        if (pop.dataset.lastHtml !== nextPopHtml) {
          pop.dataset.lastHtml = nextPopHtml;
          pop.innerHTML = nextPopHtml;
        }
      }
      const summary = ensureSummary(bar);
      const liveSpan =
        '<span style="display:inline-flex;align-items:center;gap:6px;color:' + liveBadge.color + ';font-weight:' + (liveBadge.idle ? '400' : '500') + ';">' +
        '<span style="width:6px;height:6px;border-radius:50%;background:' + liveBadge.dot + ';display:inline-block;"></span>' +
        esc(liveBadge.barText) + '</span>';
      const ttftBarText =
        Number(d.lastTtftMs) > 0
          ? 'TTFT ' + L.ttftLastShort + ' ' + formatTtft(d.lastTtftMs) + ' · ' + L.ttftAvgShort + ' ' + formatTtft(d.avgTtftMs)
          : 'TTFT --';
      const partMap = {
        status: liveSpan,
        turns: '<span style="display:inline-flex;align-items:center;gap:5px;">' + gaugeSvg + turns + ' ' + L.turns + ' ' + steps + ' ' + L.steps + ' · ' + (d.tps || '--') + ' tok/s</span>',
        ttft: '<span style="display:inline-flex;align-items:center;gap:5px;font-variant-numeric:tabular-nums;">' + zapSvg + ttftBarText + '</span>',
        tokens: '<span style="display:inline-flex;align-items:center;gap:5px;">' + dbSvg + formatTok(totalTokens) + ' tok · ' + L.cacheHit + ' ' + cacheHitRate + '%</span>',
        context: '<span id="agy-context-trigger" style="display:inline-flex;align-items:center;gap:5px;">' + ringSvg + pct + '%</span>',
      };
      const sep = '<span style="opacity:0.35">|</span>';
      const nextSummaryHtml = ITEMS.map((k) => partMap[k]).filter(Boolean).join(sep);
      summary.style.cursor = CLICK_TARGET ? 'pointer' : 'default';
      summary.title = CLICK_TARGET || '';
      if (summary.dataset.lastHtml !== nextSummaryHtml) {
        summary.dataset.lastHtml = nextSummaryHtml;
        summary.innerHTML = nextSummaryHtml;
      }
      const findAppInternals = () => {
        const root = document.getElementById('root') || document.body.firstElementChild;
        const fk = Object.keys(root || {}).find(
          (k) => k.startsWith('__reactContainer') || k.startsWith('__reactFiber')
        );
        if (!fk) return null;
        const stack = [root[fk]];
        const seen = new Set();
        let store = null;
        let ext = null;
        let isV2 = null;
        let steps = 0;
        while (stack.length && steps < 200) {
          const node = stack.pop();
          if (!node || seen.has(node)) continue;
          seen.add(node);
          steps++;
          const val = node.memoizedProps?.value;
          if (val) {
            if (!store && val.store?.dispatch && val.store?.getState) store = val.store;
            if (!ext && typeof val.get === 'function') {
              try {
                const e = val.get('extensibility');
                if (e?.provider?.getState && e?.resolveSidecarUrl) {
                  ext = e;
                  isV2 = val.get('auxPaneComponent')?.redesignEnabled === true;
                }
              } catch {}
            }
          }
          if (store && ext) break;
          if (node.sibling) stack.push(node.sibling);
          if (node.child) stack.push(node.child);
        }
        return store ? { store, ext, isV2 } : null;
      };

      const parseSidecarTarget = (raw, sidecars) => {
        if (raw.startsWith('sidecar__')) {
          const rest = raw.slice('sidecar__'.length);
          const sepIdx = rest.lastIndexOf('__');
          if (sepIdx > 0) {
            return { sidecarId: rest.slice(0, sepIdx), path: rest.slice(sepIdx + 2) || '/' };
          }
          return { sidecarId: rest, path: '/' };
        }
        if (/^sidecar:\\/\\//i.test(raw)) {
          const rest = raw.replace(/^sidecar:\\/\\//i, '').replace(/^\\/+/, '');
          const matched = (sidecars || [])
            .map((d) => d.sidecarId)
            .filter((id) => rest === id || rest.startsWith(id + '/'))
            .sort((a, b) => b.length - a.length)[0];
          if (matched) {
            return { sidecarId: matched, path: rest.slice(matched.length) || '/' };
          }
        }
        return null;
      };

      const openClickTarget = (target, conversationId) => {
        if (/^https?:\\/\\//i.test(target)) {
          window.open(target, '_blank', 'noopener,noreferrer');
          return;
        }
        const internals = findAppInternals();
        const panelScope = { kind: 'cascadeId', cascadeId: conversationId };
        if (internals?.store && internals?.ext) {
          const sidecars = internals.ext.provider.getState() || [];
          const parsed = parseSidecarTarget(target, sidecars);
          if (parsed) {
            const sc = sidecars.find((d) => d.sidecarId === parsed.sidecarId);
            const views = sc?.config?.uiConfig?.views || [];
            const norm = (p) => String(p || '/').replace(/^\\/+/, '');
            const view = views.find((v) => norm(v.path) === norm(parsed.path)) || views[0];
            if (sc?.baseUrl && view) {
              const url = internals.ext.resolveSidecarUrl(sc.baseUrl, view.path);
              const title = view.title || sc.config?.uiConfig?.displayName || sc.sidecarId;
              const tabId = 'sidecar__' + sc.sidecarId + '__' + view.path;
              const useV2 = internals.isV2 ?? Boolean(internals.store.getState()?.sidePanelV2);
              internals.store.dispatch({
                type: useV2 ? 'sidePanelV2/setContent' : 'sidePanel/setContent',
                payload: {
                  panelScope,
                  content: {
                    type: 'sidecarView',
                    sidecarView: { sidecarId: sc.sidecarId, path: view.path, url, title },
                  },
                  tabId,
                  ...(useV2 ? { keepOpen: true } : {}),
                },
              });
              internals.store.dispatch({
                type: 'sidePanel/setSidePanelOpen',
                payload: { panelScope, isOpen: true },
              });
              return;
            }
          }
        }
        if (internals?.store) {
          internals.store.dispatch({
            type: 'sidePanel/setSidePanelOpen',
            payload: { panelScope, isOpen: true },
          });
        }
        const u = new URL(location.href);
        u.searchParams.set('tab', target);
        history.pushState({}, '', u.toString());
        window.dispatchEvent(new PopStateEvent('popstate'));
      };

      summary.onclick = CLICK_TARGET ? () => openClickTarget(CLICK_TARGET, convId) : null;
    };

    window.__agyRenderStats = (convId, d) => {
      window.__agyStatsLastPush = Date.now();
      const bar = ensureBar();
      if (!bar) return;
      const m = location.pathname.match(/\\/c\\/([a-zA-Z0-9_-]+)/);
      if (!m || !convId || m[1] !== convId || !d) {
        setPlainStatus(bar, L.waiting);
        return;
      }
      renderData(bar, d, convId);
    };

    let inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      const bar = ensureBar();
      if (!bar) return;
      const m = location.pathname.match(/\\/c\\/([a-zA-Z0-9_-]+)/);
      if (!m) {
        setPlainStatus(bar, L.waiting);
        return;
      }
      if (window.__agyStatsLastPush && Date.now() - window.__agyStatsLastPush < 4000) {
        return;
      }
      inFlight = true;
      try {
        const res = await fetch('http://127.0.0.1:' + STATS_PORT + '/stats?id=' + encodeURIComponent(m[1]), {
          headers: { 'X-QoL-Token': STATS_TOKEN },
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const d = await res.json();
        renderData(bar, d, m[1]);
      } catch {
        if (!window.__agyStatsLastPush || Date.now() - window.__agyStatsLastPush >= 6000) {
          setPlainStatus(bar, L.disconnected);
        }
      } finally {
        inFlight = false;
      }
    };

    const initBar = ensureBar();
    if (initBar) setPlainStatus(initBar, L.waiting);
    window.__agyStatsTimer = setInterval(refresh, 1000);
    return 'stats-ok';
  })()`;
}

export function buildStatsBarRemoveJS() {
  return `(() => {
    if (window.__agyStatsTimer) {
      clearInterval(window.__agyStatsTimer);
      window.__agyStatsTimer = null;
    }
    window.__agyRenderStats = null;
    window.__agyStatsLastPush = 0;
    window.__agyStatsPort = null;
    window.__agyStatsVersion = null;
    const bar = document.getElementById('agy-stats-bar');
    if (bar) bar.remove();
    return 'stats-removed';
  })()`;
}

const lastPushedByWs = new Map();

export async function pushStatsToPage(wsUrl, opts = {}) {
  try {
    const check = await evalOverCDP(
      wsUrl,
      `(() => {
        const m = location.pathname.match(/\\/c\\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : '';
      })()`
    );
    const convId = check?.result?.value || '';
    const data = convId ? computeConversationStats(convId) : null;
    const payload = JSON.stringify(data);
    const prev = lastPushedByWs.get(wsUrl);
    if (!opts.force && prev && prev.convId === convId && prev.payload === payload) {
      return;
    }
    await evalOverCDP(
      wsUrl,
      `(() => {
        if (typeof window.__agyRenderStats === 'function') {
          window.__agyRenderStats(${JSON.stringify(convId)}, ${payload});
        }
      })()`
    );
    lastPushedByWs.set(wsUrl, { convId, payload });
    if (lastPushedByWs.size > 50) {
      lastPushedByWs.delete(lastPushedByWs.keys().next().value);
    }
  } catch {
    // ignore transient CDP error
  }
}

export const CLEAN_INPUT_CSS = `
  *, *::before, *::after {
    box-shadow: none !important;
  }
  :focus-visible:not([contenteditable], textarea, input, [role="textbox"]) {
    outline: 2px solid light-dark(rgba(10, 10, 12, 0.55), rgba(255, 255, 255, 0.6)) !important;
    outline-offset: 1px !important;
  }
  .surface-composer,
  .agy-user-bubble,
  .agy-takeover-card,
  .agy-overlay,
  .surface-glass,
  [role="dialog"],
  [role="alertdialog"],
  [role="menu"],
  [data-select-popup],
  [data-popover-popup],
  [data-hover-card-popup],
  [data-radix-popper-content-wrapper] > * {
    border: 1px solid light-dark(rgba(10, 10, 12, 0.12), rgba(255, 255, 255, 0.14)) !important;
  }
  .surface-composer {
    padding: 0 !important;
    transition: border-color 160ms ease !important;
  }
  .surface-composer:focus-within {
    border-color: light-dark(rgba(10, 10, 12, 0.22), rgba(255, 255, 255, 0.22)) !important;
  }
  .surface-composer > .surface-composer-card {
    border: 0 !important;
  }
  .surface-composer > :not(.surface-composer-card, .voice-glow-ring, [hidden], [class*="grid-rows-[0fr]"], .agy-floating-composer-shelf-wrap:not([data-open="true"])) ~ .surface-composer-card {
    border-top-left-radius: 0 !important;
    border-top-right-radius: 0 !important;
    border-top: 1px solid var(--card-border, light-dark(rgba(10, 10, 12, 0.08), rgba(255, 255, 255, 0.08))) !important;
  }
  [data-slot="toggle-group"] > button[data-pressed],
  .agy-sidebar-row[data-selected="true"],
  .agy-sidebar-raised {
    box-shadow: inset 0 0 0 1px light-dark(rgba(10, 10, 12, 0.09), rgba(255, 255, 255, 0.09)) !important;
  }
  [data-main-content-body]::after,
  [data-side-panel-body]::after,
  [data-hoisted-slot-rim="side"],
  [data-testid="bottom-terminal-panel"]::after {
    box-shadow: inset 0 0 0 0.5px var(--card-edge, light-dark(rgba(0, 0, 0, 0.12), rgba(255, 255, 255, 0.10))) !important;
  }
  [data-tiling-pane]::after {
    box-shadow: inset 0 0 0 0.5px var(--card-edge, light-dark(rgba(0, 0, 0, 0.12), rgba(255, 255, 255, 0.10))), 0 0 0 var(--card-radius, 0.75rem) var(--shell-canvas, transparent) !important;
  }
  .agy-inset-shell [data-peek-surface]::after {
    box-shadow: 0 0 0 0.5px var(--card-edge, light-dark(rgba(0, 0, 0, 0.12), rgba(255, 255, 255, 0.10))) !important;
  }
  [data-split-panes] .agy-sheet[data-sheet-inset] [data-testid="tiling-splitter"][data-axis="horizontal"]::before,
  [data-split-panes] .agy-sheet[data-sheet-inset] [data-testid="tiling-splitter"][data-axis="horizontal"] > :first-child,
  [data-split-panes] .agy-sheet[data-sheet-inset] [data-testid="tiling-splitter"] > [data-splitter-band]::after,
  .agy-sheet[data-side-panel-docked] [data-side-panel-strip]:not([data-active-tab-id="newTab__empty"])::before {
    box-shadow: inset 0.5px 0 0 var(--card-edge, light-dark(rgba(0, 0, 0, 0.12), rgba(255, 255, 255, 0.10))) !important;
  }
  body[data-has-browser-hole="true"] .agy-sheet[data-sheet-inset] :is([data-main-content-body], [data-side-panel-body]) {
    box-shadow: 0 0 0 calc(var(--card-gap, 0.5rem) + var(--card-radius, 0.75rem)) var(--shell-canvas, transparent) !important;
  }
  body[data-has-browser-hole="true"] .agy-inset-shell .agy-sheet[data-sheet-inset] [data-side-panel-strip]:not([data-has-browser-hole="true"]) {
    box-shadow: var(--card-gap, 0.5rem) 0 0 var(--shell-canvas, transparent) !important;
  }
  [role="switch"] > span {
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18), 0 0 0 0.5px rgba(0, 0, 0, 0.08) !important;
  }
`;

export function buildEscCancelInjectJS(lang = 'zh') {
  const hintText = JSON.stringify(
    lang === 'en' ? 'Press ESC again to cancel' : '再按一次 ESC 取消对话'
  );
  return `(() => {
    if (window.__agyEscCancelHandler) {
      window.removeEventListener('keydown', window.__agyEscCancelHandler, true);
    }
    if (window.__agyEscToastTimer) {
      clearTimeout(window.__agyEscToastTimer);
      window.__agyEscToastTimer = null;
    }
    const oldToast = document.getElementById('agy-esc-toast');
    if (oldToast) oldToast.remove();

    const HINT_TEXT = ${hintText};
    let armedUntil = 0;

    const hideToast = () => {
      armedUntil = 0;
      if (window.__agyEscToastTimer) {
        clearTimeout(window.__agyEscToastTimer);
        window.__agyEscToastTimer = null;
      }
      const el = document.getElementById('agy-esc-toast');
      if (el) {
        el.style.opacity = '0';
        el.style.transform = 'translate(-50%, -46%) scale(0.97)';
      }
    };

    const showToast = (composer) => {
      let el = document.getElementById('agy-esc-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'agy-esc-toast';
        el.style.cssText =
          'position:fixed;z-index:100001;pointer-events:none;padding:9px 16px;border-radius:999px;' +
          'background:var(--card,light-dark(rgba(255,255,255,0.94),rgba(24,24,30,0.92)));border:1px solid var(--card-border,light-dark(rgba(10,10,12,0.14),rgba(255,255,255,0.14)));' +
          'box-shadow:light-dark(0 8px 28px rgba(10,10,12,0.12),0 8px 28px rgba(0,0,0,0.45));backdrop-filter:blur(12px);' +
          'color:var(--foreground,light-dark(#0a0a0c,rgba(255,255,255,0.92)));font-size:13px;font-weight:500;letter-spacing:0.01em;' +
          'font-family:system-ui,-apple-system,sans-serif;white-space:nowrap;' +
          'opacity:0;transform:translate(-50%,-46%) scale(0.97);transition:opacity 0.16s ease,transform 0.16s ease;';
        document.body.appendChild(el);
      }
      const r = composer.getBoundingClientRect();
      el.style.left = Math.round(r.left + r.width / 2) + 'px';
      el.style.top = Math.round(r.top / 2) + 'px';
      el.textContent = HINT_TEXT;
      requestAnimationFrame(() => {
        el.style.opacity = '1';
        el.style.transform = 'translate(-50%, -50%) scale(1)';
      });
      if (window.__agyEscToastTimer) clearTimeout(window.__agyEscToastTimer);
      window.__agyEscToastTimer = setTimeout(hideToast, 2000);
    };

    window.__agyEscCancelHandler = (e) => {
      if (e.key !== 'Escape' || e.repeat || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const blocking = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .agy-overlay, [data-select-popup], [data-popover-popup], [data-hover-card-popup], [data-bottom-sheet-popup]:not([data-closed]), [data-radix-popper-content-wrapper]')].some((el) => {
        if ((el.getAttribute('aria-label') || '').startsWith('Typeahead')) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      });
      if (blocking) return;
      const allComposers = [...document.querySelectorAll('.surface-composer')];
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const composer =
        allComposers.find((el) => isVisible(el) && !el.closest('[data-testid="aux-pane-floating-composer-host"]')) ||
        allComposers.find(isVisible) ||
        allComposers[0] ||
        null;
      if (!composer) return;
      const btn = composer.querySelector('button[data-testid="input-cancel-button"], button[data-tooltip-id="input-send-button-cancel-tooltip"]') ||
        [...composer.querySelectorAll('button')].find((b) => /cancel|stop|取消|停止/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-tooltip-id') || '')));
      if (!btn || btn.disabled) {
        hideToast();
        return;
      }
      e.preventDefault();
      const now = Date.now();
      if (now < armedUntil) {
        hideToast();
        btn.click();
      } else {
        armedUntil = now + 2000;
        showToast(composer);
      }
    };
    window.addEventListener('keydown', window.__agyEscCancelHandler, true);
    window.__agyEscCancelVersion = ${ESC_CANCEL_VERSION};
    return 'esc-ok';
  })()`;
}

export function buildEscCancelRemoveJS() {
  return `(() => {
    if (window.__agyEscCancelHandler) {
      window.removeEventListener('keydown', window.__agyEscCancelHandler, true);
      window.__agyEscCancelHandler = null;
    }
    window.__agyEscCancelVersion = null;
    if (window.__agyEscToastTimer) {
      clearTimeout(window.__agyEscToastTimer);
      window.__agyEscToastTimer = null;
    }
    const toast = document.getElementById('agy-esc-toast');
    if (toast) toast.remove();
    return 'esc-removed';
  })()`;
}

export async function applyConfig(rawCfg, logFn = console.log, opts = {}) {
  const cfg = normalizeConfig(rawCfg);
  const tr = t(cfg);
  const parts = [];

  if (cfg.enableWallpaper) {
    if (opts.tolerantWallpaper && !cfg.imagePath) {
      parts.push(buildRemoveJS(WALLPAPER_STYLE_ID));
    } else {
      try {
        const bgUrl = await resolveWallpaperBgUrl(cfg.imagePath, cfg.lang);
        const opacity = normalizeOpacity(cfg.opacity, 0.12);
        const wpCss = `
          body::before {
            content: "";
            position: fixed;
            inset: 0;
            z-index: 99999;
            pointer-events: none;
            background-image: url(${JSON.stringify(bgUrl)});
            background-size: cover;
            background-position: center;
            background-repeat: no-repeat;
            opacity: ${opacity};
          }
        `;
        parts.push(buildInjectJS(WALLPAPER_STYLE_ID, wpCss));
      } catch (err) {
        if (opts.tolerantWallpaper) {
          parts.push(buildRemoveJS(WALLPAPER_STYLE_ID));
        } else {
          throw err;
        }
      }
    }
  } else {
    parts.push(buildRemoveJS(WALLPAPER_STYLE_ID));
  }

  if (cfg.enableInputStyle) {
    parts.push(buildInjectJS(UI_STYLE_ID, CLEAN_INPUT_CSS, UI_STYLE_VERSION));
  } else {
    parts.push(buildRemoveJS(UI_STYLE_ID));
  }

  if (cfg.enableStatsBar) {
    const statsPort =
      opts.statsPort ||
      (await resolveStatsPort({ startServer: Boolean(opts.startStatsServer) }));
    parts.push(
      buildStatsBarInjectJS(cfg.lang, cfg.statsClickTarget, cfg.statsBarItems, statsPort)
    );
  } else {
    parts.push(buildStatsBarRemoveJS());
  }

  if (cfg.enableEscCancel) {
    parts.push(buildEscCancelInjectJS(cfg.lang));
  } else {
    parts.push(buildEscCancelRemoveJS());
  }

  const expression = parts.join('; ');
  const targets = await ensureCDPReady(
    logFn,
    opts.launch !== false,
    getCdpPort(cfg),
    cfg.lang
  );
  const pages = targets.filter(isInjectablePage);
  if (pages.length === 0) {
    throw new Error(tr.errNoPages);
  }

  for (const page of pages) {
    await evalOverCDP(page.webSocketDebuggerUrl, expression);
    if (cfg.enableStatsBar) {
      await pushStatsToPage(page.webSocketDebuggerUrl, { force: true });
    }
  }

  return pages.length;
}
