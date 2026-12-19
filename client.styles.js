/**
 * Client styles chunk — the carousel section's injected stylesheet and its
 * idempotent per-document injector, split out of client.js as a package-local
 * chunk (resolved by the host loader via require.async('./client.styles.js')).
 *
 * Self-contained by contract: no component, bridge or dictionary dependency;
 * the factory only closes over the CSS vocabulary and the Document-ish guards.
 * The section's first paint stays non-blocking — injection happens on apply
 * and is re-checked at mount through the same id-guarded path.
 */
window.__ModuleLoader__.load({
  id: '@lokkie-s-org/dsh-chatgpt-codex-rotation',
  chunk: 'client.styles.js',
  factory() {
    // -----------------------------------------------------------------------
    // SECTION — client styles: the injected stylesheet (SECTION_CSS) plus
    // its idempotent per-document injection helpers. Self-contained: no
    // component or bridge dependency; the factory returns the vocabulary and
    // the injector so client.js can mount against them after require.async.
    // -----------------------------------------------------------------------

    /** Id of the injected stylesheet tag; the duplicate-injection guard key. */
    const STYLE_ID = 'ccc-styles'

    /**
     * The whole ccc-* vocabulary, dark-theme aware. Structural chrome rides
     * the DSH --dsw-* design tokens with rgba fallbacks (so the page reads
     * on dark even where a token is absent); semantic accents (badges, hot
     * bar, error/warning) use literal dark-readable colors. Spacing is a
     * 4px rhythm; the usage row is a label | track | value grid so the bar
     * track always owns the flexible middle column. The label and value
     * columns are fixed-width (ch), so the track — and thus bar alignment —
     * never depends on the value/reset text length, and the tabular-nums
     * digits plus a min-width floor keep ticking countdowns from reflowing
     * it.
     */
    const SECTION_CSS = [
      '.ccc-page{display:flex;flex-direction:column;gap:14px;padding:4px 2px 12px;color-scheme:dark;font-family:var(--dsw-font-family,inherit);}',
      '.ccc-page p{margin:0;}',
      '.ccc-page h3{margin:0;font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);}',
      '.ccc-description{max-width:76ch;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.65));}',
      '.ccc-connection-hint{max-width:76ch;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.65));}',
      '.ccc-status-strip{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.ccc-status-strip button{margin-left:auto;}',
      '.ccc-cards{display:flex;flex-direction:column;gap:12px;}',
      '.ccc-card{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border-radius:var(--dsw-radius-lg,10px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,rgba(255,255,255,.12)));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04)));}',
      '.ccc-card-active{border-color:var(--dsw-alias-brand-primary,rgba(96,165,250,.55));box-shadow:0 0 0 1px var(--dsw-alias-brand-primary,rgba(96,165,250,.35));}',
      '.ccc-card-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.ccc-card-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:14px;}',
      '.ccc-badge-active,.ccc-badge-plan{display:inline-flex;align-items:center;border-radius:999px;padding:2px 9px;font-size:11px;line-height:1.5;white-space:nowrap;border:1px solid transparent;}',
      '.ccc-badge-active{background:rgba(74,222,128,.14);border-color:rgba(74,222,128,.35);color:#86efac;}',
      '.ccc-badge-plan{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.16);color:rgba(255,255,255,.72);}',
      '.ccc-card-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
      '.ccc-rename-row{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0;}',
      '.ccc-confirm-row{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.72));}',
      '.ccc-usage-row{display:grid;grid-template-columns:12ch minmax(140px,1fr) 34ch;align-items:center;gap:10px;}',
      '.ccc-usage-label{font-size:12px;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.66));white-space:nowrap;}',
      '.ccc-bar-track{position:relative;height:7px;min-width:140px;border-radius:999px;background:var(--dsw-alias-bg-skeleton,rgba(255,255,255,.12));overflow:hidden;}',
      '.ccc-bar-track-empty{background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.07));}',
      '.ccc-bar-fill{position:relative;height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary,#60a5fa);transition:width .25s ease;}',
      // Contrast assumption: the translucent deep maroon reads over BOTH the dark track and the white fill (stack) — no design token needed.
      '.ccc-bar-capzone{position:absolute;top:0;bottom:0;left:0;border-radius:inherit;background:rgba(41,7,7,.75);pointer-events:none;}',
      '.ccc-bar-hot{background:#fb923c;}',
      '.ccc-bar-mark{position:absolute;top:0;bottom:0;width:2px;border-radius:1px;background:rgba(255,255,255,.85);pointer-events:none;}',
      '.ccc-usage-value{font-size:12px;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.78));white-space:nowrap;min-width:24ch;font-variant-numeric:tabular-nums;}',
      '.ccc-usage-muted{font-size:12px;color:var(--dsw-alias-label-tertiary,rgba(255,255,255,.48));}',
      '.ccc-thresholds{display:flex;align-items:center;gap:12px;flex-wrap:wrap;}',
      '.ccc-threshold-cell{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.66));}',
      '.ccc-cap-chip,.ccc-id-chip{display:inline-flex;align-items:center;border-radius:999px;padding:2px 9px;font-size:11px;line-height:1.5;white-space:nowrap;background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.07));border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));color:var(--dsw-alias-label-secondary,rgba(255,255,255,.72));font-variant-numeric:tabular-nums;}',
      '.ccc-input{flex:1 1 auto;min-width:0;background:var(--dsw-alias-bg-base,rgba(0,0,0,.25));border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));border-radius:var(--dsw-radius-md,6px);color:var(--dsw-alias-label-primary,inherit);padding:6px 10px;font-size:13px;font-family:inherit;}',
      '.ccc-input::placeholder{color:var(--dsw-alias-label-dimmed,rgba(255,255,255,.35));}',
      '.ccc-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#60a5fa);box-shadow:0 0 0 2px rgba(96,165,250,.22);}',
      '.ccc-input-narrow{flex:0 0 auto;width:88px;}',
      '.ccc-page button{appearance:none;-webkit-appearance:none;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.07));color:var(--dsw-alias-label-primary,inherit);border-radius:var(--dsw-radius-md,6px);padding:5px 11px;font-size:12px;line-height:1.4;font-family:inherit;cursor:pointer;transition:background-color .12s ease,border-color .12s ease;}',
      '.ccc-page button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12));border-color:var(--dsw-alias-border-l3,rgba(255,255,255,.28));}',
      '.ccc-page button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#60a5fa);outline-offset:1px;}',
      '.ccc-page button:disabled{opacity:.45;cursor:default;}',
      '.ccc-page input[type=checkbox]{accent-color:var(--dsw-alias-brand-primary,#60a5fa);width:14px;height:14px;}',
      '.ccc-error{padding:8px 12px;border-radius:var(--dsw-radius-md,8px);background:rgba(248,113,113,.12);border:1px solid rgba(248,113,113,.38);color:#fca5a5;font-size:13px;line-height:1.5;}',
      '.ccc-warning{display:inline-flex;align-items:center;padding:3px 9px;border-radius:999px;background:rgba(251,191,36,.1);border:1px solid rgba(251,191,36,.32);color:#fcd34d;font-size:12px;line-height:1.5;}',
      '.ccc-conflict{padding:8px 12px;border-radius:var(--dsw-radius-md,8px);background:rgba(251,191,36,.1);border:1px solid rgba(251,191,36,.32);color:#fcd34d;font-size:13px;line-height:1.5;}',
      '.ccc-prompt{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04));font-size:13px;}',
      '.ccc-prompt-row{display:flex;align-items:center;gap:8px;}',
      '.ccc-prompt-options{display:flex;gap:8px;flex-wrap:wrap;}',
      '.ccc-attempt{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);border:1px solid rgba(96,165,250,.3);background:rgba(96,165,250,.07);font-size:13px;}',
      '.ccc-attempt-phase{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,rgba(255,255,255,.85));}',
      '.ccc-notices{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(255,255,255,.6));}',
      '.ccc-notices a{color:var(--dsw-alias-link,#93c5fd);text-decoration:none;}',
      '.ccc-notices a:hover{text-decoration:underline;}',
      '.ccc-card-login{display:flex;}',
      '.ccc-import h4{margin:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);}',
      '.ccc-import-preview{display:flex;flex-direction:column;gap:8px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08));font-size:13px;}',
      '.ccc-add-row{display:flex;}',
      '.ccc-card-skeleton{justify-content:center;min-height:92px;}',
      '@keyframes ccc-skeleton-pulse{0%,100%{opacity:.55}50%{opacity:.95}}',
      '.ccc-card-skeleton .ccc-usage-muted{animation:ccc-skeleton-pulse 1.6s ease-in-out infinite;}',
    ].join('\n')

    /**
     * True when `candidate` can carry the injection — a Document-ish
     * object that creates elements and owns an append target (head or body).
     * Guards both the context document and the global-document fallback.
     */
    function documentLike(candidate) {
      if (!candidate || typeof candidate !== 'object') return false
      if (typeof candidate.createElement !== 'function') return false
      const head = candidate.head
      const body = candidate.body
      return (Boolean(head) && typeof head.appendChild === 'function')
        || (Boolean(body) && typeof body.appendChild === 'function')
    }

    /**
     * Resolve the document to style into — the passed doc when it is
     * document-like, else the global `document` when one exists, else null
     * (skip injection; only reachable outside a browser). Shared by apply and
     * ensureSectionStyles so both record and re-check the same target.
     * @param doc - a Document-ish candidate; may be null/undefined.
     * @returns the usable document, or null when none is usable anywhere.
     */
    function ensureUsableDocument(doc) {
      if (documentLike(doc)) return doc
      if (typeof document !== 'undefined' && documentLike(document)) return document
      return null
    }

    /**
     * Inject the section stylesheet once per document: a re-mount (or a
     * second apply) finds the existing #ccc-styles tag and skips, so the
     * section never accumulates duplicate <style> elements. The doc argument
     * goes through ensureUsableDocument first: a null or non-document
     * value falls back to the global document instead of skipping entirely;
     * injection is only skipped when no usable document exists at all.
     * @param doc - a Document-ish object (createElement/getElementById/head/
     * body); anything else resolves via ensureUsableDocument.
     */
    function ensureSectionStyles(doc) {
      const usable = ensureUsableDocument(doc)
      if (usable === null) return
      const host = [usable.head, usable.body]
        .find((node) => Boolean(node) && typeof node.appendChild === 'function') ?? null
      if (host === null) return
      if (typeof usable.getElementById === 'function' && usable.getElementById(STYLE_ID) !== null) return
      const style = usable.createElement('style')
      style.id = STYLE_ID
      style.textContent = SECTION_CSS
      host.appendChild(style)
    }

    /**
     * The document of the most recent apply: what ensureUsableDocument
     * resolved at apply time (possibly the global fallback when the context
     * carries no — or a proxy-throws-on — document). The section's mount-time
     * effect re-checks the stylesheet against it, so styling never depends
     * solely on the apply-time context assumptions; ensureSectionStyles is
     * idempotent via the #ccc-styles guard.
     */
    return { STYLE_ID, SECTION_CSS, documentLike, ensureUsableDocument, ensureSectionStyles }
  },
})
