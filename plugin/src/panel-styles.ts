export const panelStyles = `
/* These rules are scoped to the temporary HTML dialog in Zotero's chrome.
   The host skin sets its own margins and heights on HTML controls. */
#paperbridge-panel {
  --paper:var(--color-background, #fff);
  --ink:var(--fill-primary,#1e1f21);
  --muted:#64676b;
  --rule:var(--color-border50,#e5e5e6);
  --edge:var(--color-border,#cacbce);
  --hover:var(--fill-quinary,#f1f2f3);
  --link:#205da3; --primary:#205fae; --link-hover:#184980;
  --online:#187447; --alert:#96440f; --danger:#b22625;
  --pad:24px;
  --code:ui-monospace,"SFMono-Regular",Consolas,monospace;
  position:fixed; inset:0; z-index:2147483645; display:flex; align-items:center;
  justify-content:center; background:rgba(0,0,0,.23);
  color-scheme:light dark; color:var(--ink);
  font:13px/1.45 system-ui,"PingFang SC","Microsoft YaHei UI",sans-serif;
  font-variant-numeric:tabular-nums; text-align:left; letter-spacing:normal;
  & *, & *::before, & *::after {box-sizing:border-box;min-width:0}
  & [hidden] {display:none!important}
  & .pb-dialog {
    display:block; position:relative; max-width:calc(100vw - 28px); max-height:90vh;
    padding:18px var(--pad) 22px; overflow:auto; overflow-wrap:anywhere; user-select:text;
    background:var(--paper); color:var(--ink); border-radius:9px;
    box-shadow:0 0 0 1px rgba(0,0,0,.14),0 8px 36px rgba(0,0,0,.16);
    container:pb / inline-size;
  }
  & :is(strong,b) {color:var(--ink);font-weight:600}
  & .pb-row, & .pb-buttons, & .pb-pager, & .pb-footer {
    display:flex;align-items:center;flex-wrap:wrap;gap:8px;
  }
  & .pb-header {display:flex;gap:10px;align-items:center}
  & .pb-brand {flex:none;display:flex;align-items:center;font-size:13px;letter-spacing:-.15px}
  & .pb-brand img {width:22px;height:22px;display:block}
  & .pb-heading {color:var(--ink);margin:15px 0 6px;font:600 19px/1.35 system-ui,sans-serif;letter-spacing:0}
  & .pb-hint, & .pb-note, & .pb-privacy, & .pb-explain {font-size:12px;line-height:1.6;color:var(--muted)}
  & .pb-body {margin-top:16px}
  & .pb-sr {position:absolute;clip-path:inset(50%);overflow:hidden;white-space:nowrap;width:1px;height:1px}
  & :is(button,input,select) {
    appearance:none;box-sizing:border-box;min-width:0;max-width:100%;height:auto;
    min-height:32px;max-height:none;margin:0;border:1px solid var(--edge);
    padding:5px 10px;border-radius:5px;font:inherit;font-size:13px;line-height:20px;
    text-indent:0;text-transform:none;letter-spacing:normal;box-shadow:none;
    background:var(--paper);color:var(--ink);
  }
  & label {display:block;line-height:18px;font-size:13px;font-weight:500;margin:14px 0}
  & label>span {display:block;margin:0 0 5px}
  & :is(input,select) {display:block;width:100%;min-height:34px;font-weight:400;user-select:text}
  & select {
    padding-inline-end:30px;text-overflow:ellipsis;
    background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);
    background-position:calc(100% - 15px) 50%,calc(100% - 10px) 50%;background-size:5px 5px;background-repeat:no-repeat;
  }
  & input::placeholder {font-family:system-ui,sans-serif;letter-spacing:0;color:var(--muted);opacity:1}
  & button {display:inline-flex;align-items:center;justify-content:center;cursor:pointer;
    padding-inline:13px;font-weight:500;white-space:nowrap;user-select:none}
  & button:not(:disabled):hover {background-color:var(--hover)}
  & :is(button,select,input):disabled {opacity:.55;cursor:default}
  & :is(button,input,select,summary):focus-visible {outline:2px solid var(--link);outline-offset:2px}
  & button.pb-primary {background:var(--primary);border-color:transparent;color:white}
  & button.pb-primary:not(:disabled):hover {background:var(--link-hover)}
  & :is(.pb-quiet,.pb-close,.pb-reload,.pb-disclosure,.pb-locate,.pb-danger) {
    border:0;background:transparent;min-height:28px;padding:4px 8px;color:var(--muted);font-weight:400;
  }
  & .pb-danger {color:var(--danger)}
  & .pb-quiet, & .pb-locate {color:var(--link)}
  & .pb-header :is(.pb-close,.pb-quiet):last-child {margin-inline-start:auto}
  & .pb-close {width:28px;flex:none;position:relative;font-size:0;line-height:0}
  & .pb-close::before, & .pb-close::after {content:"";position:absolute;width:14px;height:1.5px;background:currentColor;transform:rotate(45deg)}
  & .pb-close::after {transform:rotate(-45deg)}
  & .pb-warning:not(:empty) {margin-top:12px;color:var(--danger);font-size:13px;line-height:1.5;white-space:pre-wrap}
  & .pb-success {color:var(--online);margin:4px 0 14px}
  & button.pb-group-choice {display:grid;grid-template-columns:1fr;gap:2px;width:100%;white-space:normal;
    margin:0;padding:12px 2px;border:none;border-top:1px solid var(--rule);border-radius:0;text-align:left}
  & .pb-group-choice:last-of-type {border-bottom:1px solid var(--rule);margin-bottom:14px}
  & .pb-group-title {font-size:14px;font-weight:600}
  & .pb-site {padding:0 0 14px;border-bottom:1px solid var(--rule)}
  & .pb-site-user {font-size:13px}
  & .pb-resume {justify-content:space-between;gap:1px 8px;padding:8px 0}
  & .pb-resume button {padding-inline:0}
  & .pb-resume-intro {display:grid;gap:8px;padding-top:16px}
  & .pb-resume-intro .pb-primary {margin-top:8px;min-height:36px}
  & .pb-requested {flex:1;font-weight:500}
  & .pb-privacy {margin:12px 0 18px}
  & .pb-verify-label {font-weight:500}
  & input.pb-verification {font:600 21px/28px var(--code);height:46px;letter-spacing:1.8px;text-align:center;
    border:none;border-radius:4px;background:var(--hover);margin:8px 0 10px}
  & .pb-connect {margin-top:12px}
  & :is(#paperbridge-upgrade-now,#paperbridge-copy) {width:100%;margin:16px 0 8px;min-height:34px}
  & .pb-upgrade-version {font-size:15px;font-weight:500;letter-spacing:.2px}
  & .pb-upgrade-explain {margin:12px 0 6px}
  &.pb-list-modal {align-items:flex-start;padding-top:min(7vh,72px)}
  & .pb-workspace {
    display:flex;flex-direction:column;padding:0;overflow:hidden;
    max-height:min(90vh,790px);
  }
  & .pb-workspace .pb-header {flex:none;gap:9px;padding:17px var(--pad) 14px}
  & .pb-reload svg {flex:none}
  & .pb-workspace .pb-heading {flex:none;margin:0;font-size:16px;line-height:22px;white-space:nowrap}
  & .pb-workspace .pb-header .pb-close {margin-inline-start:0}
  & .pb-workspace .pb-meta {margin-inline-start:auto;font-size:12px;display:flex;align-items:center;gap:10px;color:var(--muted)}
  & .pb-group-name {min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
  & .pb-meta .pb-id {flex:none;white-space:nowrap;padding-inline-start:10px;border-inline-start:1px solid var(--edge);line-height:14px}
  & .pb-reload {gap:6px;color:var(--ink);font-size:12px;flex:none}
  & .pb-workspace .pb-body {display:flex;flex-direction:column;overflow:hidden;margin:0;min-height:0}
  & .pb-workspace .pb-warning:not(:empty) {flex:none;margin:0;border-top:1px solid var(--rule);padding:12px var(--pad)}
  & .pb-nav {display:flex;align-items:center;padding:0 var(--pad);gap:24px;flex-wrap:wrap;
    border-bottom:1px solid var(--edge);flex:none}
  & .pb-tab {
    color:var(--muted);border:0;background:none;border-radius:0;padding:0;gap:6px;
    height:39px;line-height:20px;font-size:13px;position:relative;font-weight:450;
  }
  & .pb-tab:not(:disabled):hover {color:var(--ink);background:transparent}
  & .pb-tab[aria-pressed=true] {color:var(--ink);font-weight:600}
  & .pb-tab[aria-pressed=true]::after {content:"";position:absolute;bottom:-1px;left:0;right:0;height:2px;background:currentColor}
  & .pb-count {font-size:12px;color:var(--muted);font-weight:400}
  & .pb-tab[data-page=pending] .pb-count {color:var(--alert);font-weight:600}
  & .pb-content {padding:0 var(--pad);overflow-y:auto;overscroll-behavior:contain;scroll-padding:46px 0 8px;min-height:0}
  & .pb-empty {display:grid;place-items:center;text-align:center;padding:65px 0;color:var(--muted)}
  & .pb-empty-title {font-weight:450}
  & .pb-note {padding:11px 0 14px}
  & .pb-note summary {cursor:pointer;display:list-item;list-style:disclosure-closed inside;width:fit-content;padding:3px 0}
  & .pb-note[open] summary {list-style-type:disclosure-open;color:var(--ink)}
  & .pb-note summary:hover {color:var(--ink)}
  & .pb-note>div {max-width:62ch;padding:4px 0 3px}
  & .pb-id, & .pb-key, & .pb-seen, & .pb-version {font-variant-numeric:tabular-nums}
  & .pb-key {font:12px/18px var(--code)}
  & .pb-member {padding:18px 0}
  & .pb-member+.pb-member {border-top:1px solid var(--rule)}
  & .pb-summary {display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px}
  & .pb-person, & .pb-stamp, & .pb-device-meta, & .pb-file-meta {
    display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 10px
  }
  & .pb-person strong {font-size:14px;line-height:21px;font-weight:600}
  & .pb-stamp {gap:4px 18px;margin-top:4px}
  & :is(.pb-stamp,.pb-role,.pb-device-meta,.pb-build,.pb-device-id,.pb-file-meta,.pb-gap-date,.pb-gap-file,.pb-gap-by .pb-id) {
    font-size:12px;line-height:18px;color:var(--muted)
  }
  & .pb-instructions {font-size:13px;color:var(--muted);margin-top:18px}
  & input.pb-paste {margin:8px 0 3px}
  & .pb-matched {box-shadow:inset 2px 0 var(--link);padding-inline-start:12px}
  & .pb-actions {display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr) auto;align-items:end;gap:14px;margin-top:12px}
  & :is(.pb-actions,.pb-options) label {margin:0}
  & .pb-actions input {font-family:var(--code);letter-spacing:1px}
  & .pb-buttons {justify-content:flex-end;gap:10px}
  & .pb-buttons button {min-height:34px;min-width:64px}
  & .pb-options {display:grid;grid-template-columns:1fr 1fr;gap:16px 18px;align-items:end;margin:22px 0 16px}
  & .pb-options label:first-child {grid-column:1 / -1}
  & .pb-content:is([data-page=policy],[data-page=clients]) {padding-block:2px 0}
  & .pb-footer {justify-content:space-between;gap:10px;margin-top:20px;border-top:1px solid var(--rule);padding:14px 0 16px}
  & .pb-version-head {display:flex;align-items:baseline;flex-wrap:wrap;gap:3px 12px;margin:16px 0 9px}
  & .pb-version-head strong {font-size:15px;font-weight:600}
  & .pb-version-head .pb-hint:last-child {margin-left:auto}
  & .pb-rules {border-top:1px solid var(--rule);max-height:142px;overflow-y:auto;margin:10px 0}
  & .pb-rule {display:flex;gap:8px 24px;flex-wrap:wrap;font-size:13px;padding:8px 0;border-bottom:1px solid var(--rule)}
  & .pb-impact {padding:10px 0 6px;border-top:1px solid var(--rule);line-height:1.6}
  & :is(.pb-caution,.pb-version-low,.pb-attention,.pb-failed,.pb-update-alert) {color:var(--alert)}

  /* Header and rows use one track definition. The labels are repeated
     accessibly in each row and become visible on narrow windows. */
  & .pb-workspace {
    --members:minmax(0,1.52fr) minmax(0,1.05fr) minmax(0,1.62fr) 72px minmax(0,.76fr) minmax(0,.76fr) 48px;
    --files:minmax(0,1fr) 140px 108px 70px;
    --gap:14px;
  }
  & :is(.pb-columns,.pb-device,.pb-file-row,.pb-file-cols) {
    display:grid;grid-template-columns:var(--members);column-gap:var(--gap);align-items:center;
  }
  & .pb-columns, & .pb-file-cols {
    padding-block:11px 9px;color:var(--muted);position:sticky;top:0;z-index:1;background:var(--paper);font-size:12px;line-height:18px;
    border-bottom:1px solid var(--rule);
  }
  & .pb-columns .pb-col:nth-child(5), & .pb-columns .pb-col:nth-child(6) {text-align:end}
  & .pb-device {padding:16px 0}
  & .pb-device:has(.pb-disclosure[aria-expanded=true]) {border-block-color:var(--edge)}
  & .pb-device:hover .pb-disclosure {color:var(--link)}
  & .pb-device .pb-summary, & .pb-metrics {display:contents}
  & .pb-device .pb-identity {grid-area:1 / 1}
  & .pb-build {grid-area:1 / 2}
  & .pb-version {font-size:13px;color:var(--ink)}
  & .pb-coverage {grid-area:1 / 3;display:flex;align-items:center;gap:9px}
  & .pb-paper-scope {display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 14px;
    padding-block:14px 12px;border-bottom:1px solid var(--rule)}
  & .pb-scope-total {display:flex;gap:8px;align-items:baseline}
  & .pb-scope-total strong {font-size:15px}
  & .pb-scope-note {font-size:12px;color:var(--muted)}
  & .pb-scope-note.pb-attention {color:var(--alert)}
  & .pb-group-count {--members:minmax(116px,1.45fr) minmax(84px,.98fr) minmax(147px,1.6fr)
    minmax(94px,1.07fr) minmax(62px,.72fr) minmax(62px,.72fr) 48px}
  & :is(.pb-directory,.pb-entries) {grid-area:1 / 4}
  & .pb-entries .pb-detail {color:var(--muted)}
  & .pb-entries .pb-value, & .pb-local .pb-value {font-variant-numeric:tabular-nums}
  & .pb-sent {grid-area:1 / 5;text-align:end}
  & .pb-downloaded {grid-area:1 / 6;text-align:end}
  & .pb-device .pb-disclosure {grid-area:1 / 7;justify-self:end}
  & .pb-unreported {grid-column:3 / 7;grid-row:1;color:var(--muted)}
  & .pb-failed, & .pb-device-details {grid-column:1/-1}
  & .pb-device .pb-person {gap:2px 8px}
  & .pb-device .pb-person strong {font-size:14px}
  & .pb-device-meta {gap:2px 8px;align-items:center;margin-top:2px}
  & .pb-presence {white-space:nowrap}
  & .pb-presence::before {content:"";display:inline-block;width:6px;height:6px;
    margin:0 5px 2px 0;border-radius:50%;background:var(--edge)}
  & .pb-live {color:var(--online)}
  & .pb-live::before {background:currentColor}
  & .pb-ring {width:40px;height:40px;border-radius:50%;flex:none;
    display:grid;place-items:center;color:var(--ink);font-size:11px;font-weight:500;
    background:radial-gradient(closest-side,var(--paper) 84%,transparent 87%),
      conic-gradient(var(--link) var(--pct),var(--rule) 0)}
  & .pb-metric {font-size:13px;line-height:20px}
  & .pb-metric .pb-label {font-size:12px;color:var(--muted)}
  & .pb-value {font-weight:500}
  & .pb-detail {font-size:12px;line-height:18px;color:var(--muted)}
  & .pb-disclosure {padding-inline:4px 1px;gap:6px;font-size:12px;white-space:nowrap}
  & .pb-disclosure::after {content:"";width:6px;height:6px;margin:0 3px 2px 0;border:solid currentColor;
    border-width:0 1.4px 1.4px 0;transform:rotate(45deg)}
  & .pb-disclosure[aria-expanded=true] {color:var(--link)}
  & .pb-disclosure[aria-expanded=true]::after {transform:rotate(225deg);margin-block:3px 0}
  & .pb-failed {font-size:12px;line-height:18px;margin-top:7px}
  & .pb-device-details {margin:14px 0 0;padding-top:13px;border-top:1px dashed var(--edge);
    display:grid;grid-template-columns:repeat(auto-fit,minmax(205px,1fr));gap:12px 22px}
  & .pb-breakdown {display:grid;grid-template-columns:minmax(0,1fr);gap:6px 18px;align-content:start;color:var(--muted);line-height:19px}
  & .pb-pair {display:grid;grid-template-columns:69px minmax(0,1fr);column-gap:6px;align-items:baseline;font-size:12px}
  & .pb-pair strong {font-weight:450}
  & .pb-device-details > .pb-hint {grid-column:1/-1}
  & .pb-explain {grid-column:1/-1}
  & .pb-update-action {display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap;grid-column:1/-1}
  & .pb-update-action .pb-explain {flex:1 1 200px}
  & .pb-remind {min-height:29px;padding:4px 10px}
  & .pb-role-editor {display:grid;grid-column:1/-1;grid-template-columns:auto 1fr auto;
    padding-top:12px;gap:8px 15px;border-top:1px solid var(--rule);align-items:center}
  & .pb-role-editor label {display:flex;align-items:center;gap:12px;margin:0;font-size:12px}
  & .pb-role-editor label>span {margin:0;white-space:nowrap}
  & .pb-role-editor select {width:112px}
  & .pb-role-editor :is(select,button) {height:31px;min-height:31px;font-size:12px;padding-block:4px}
  & .pb-role-editor button:disabled {background:var(--hover);color:var(--muted);border-color:var(--edge);opacity:1}
  & .pb-role-help {font-size:12px;color:var(--muted);line-height:18px}
  & .pb-role-help[role=status] {color:var(--online)}
  @container pb (max-width:576px) {
    & .pb-role-editor {grid-template-columns:minmax(0,1fr) auto;gap:7px}
    & .pb-role-editor label {gap:7px}
    & .pb-role-editor select {width:min(105px,100%);padding-inline-start:6px;padding-inline-end:22px}
    & .pb-role-editor button {grid-area:1/2;padding-inline:8px}
    & .pb-role-help {grid-area:2/1/3/-1}
  }
  & .pb-device-actions {display:flex;justify-content:flex-end;flex-wrap:wrap;gap:6px 12px;grid-column:1/-1}
  & .pb-device-actions button {margin:0 0 -5px;font-size:12px}
  & .pb-content>.pb-note {border-top:1px solid var(--rule)}
  & .pb-gap-intro {display:flex;align-items:baseline;justify-content:space-between;gap:6px;
    flex-wrap:wrap;padding:17px 0 8px}
  & .pb-gap-total {font-size:15px;font-weight:600;line-height:22px}
  & :is(.pb-file-row,.pb-file-cols) {grid-template-columns:var(--files)}
  & .pb-file-row {align-items:start;padding:17px 0;margin:0;border-bottom:1px solid var(--rule)}
  & .pb-file-main {display:grid;grid-template-columns:32px minmax(0,1fr);gap:12px;align-items:start}
  & .pb-file-mark {
    position:relative;display:grid;place-items:end center;justify-self:start;
    width:29px;height:36px;margin:2px 0 0 1px;padding:0 0 4px;
    color:var(--muted);border:1px solid var(--edge);border-radius:3px;
    font:600 9px/13px system-ui,sans-serif;letter-spacing:-.1px;
  }
  & .pb-file-mark::before {content:"";position:absolute;top:-1px;right:-1px;border:solid var(--edge);
    border-width:0 0 1px 1px;width:9px;height:9px;border-bottom-left-radius:2px;
    background:linear-gradient(45deg,transparent 0 45%,var(--edge) 46% 54%,var(--paper) 55%)}
  & .pb-file-mark[data-type="PDF"] {color:var(--danger)}
  & .pb-file-mark[data-type="快照"] {font-size:10px}
  & .pb-gap-title {font-size:14px;line-height:20px;font-weight:550}
  & .pb-gap-file:not(:empty) {margin-top:3px;line-height:18px}
  & .pb-file-meta {margin-top:5px;gap:1px 10px}
  & .pb-file-meta .pb-key {color:var(--ink);letter-spacing:.1px}
  & .pb-gap-by {padding-top:1px}
  & .pb-person-label {position:absolute;clip-path:inset(50%);overflow:hidden;white-space:nowrap;width:1px;height:1px}
  & .pb-gap-by strong {display:block;font-size:13px;font-weight:500;line-height:19px}
  & .pb-gap-by .pb-id {margin-top:3px}
  & .pb-gap-date {padding-top:2px;color:var(--ink)}
  & .pb-locate {justify-self:end;min-height:28px;margin:-4px 0 0;font-size:13px;padding-inline:4px}
  & .pb-pager {min-height:47px;gap:6px 12px;justify-content:flex-end;padding:6px 0 8px}
  & .pb-pager .pb-note, & .pb-pager .pb-hint {margin-inline-end:auto;padding:0}
  & .pb-pager .pb-note[open] {flex:1 1 100%}
  & .pb-page {color:var(--muted);font-size:12px}
  & .pb-pager:empty {display:none}
  &[data-uploads] .pb-header {border-bottom:1px solid var(--edge)}
  &[data-uploads] .pb-pager {padding-inline:var(--pad);border-top:1px solid var(--rule)}
  &[data-uploads] .pb-content .pb-file-row:last-child {border-bottom:none}
  &[data-transfers] .pb-header {border-bottom:1px solid var(--rule);padding-block:15px}
  &[data-transfers] .pb-pager {border-top:1px solid var(--rule);padding:10px calc(var(--pad) - 6px)}
  &[data-transfers] .pb-note>div {font-size:12px;white-space:pre-wrap;max-width:none;line-height:1.75}
  & .pb-transfer-status {padding-top:18px;font-weight:600;font-size:16px;line-height:22px}
  & .pb-transfer-note {margin-top:6px;color:var(--alert)}
  & .pb-sync-mode {font-size:12px;color:var(--muted);margin:5px 0 16px}
  & .pb-issue {padding:13px 0 15px;border-top:1px solid var(--rule)}
  & .pb-issue-meta {display:flex;gap:10px;color:var(--muted);font-size:12px}
  & .pb-issue-title:not(:empty) {margin:4px 0 3px;font-weight:550;font-size:14px}
  & .pb-issues:empty {display:none}
  & .pb-more-issues {padding-bottom:10px;color:var(--muted);font-size:12px}
  @media (prefers-color-scheme:dark) {
    --paper:var(--color-background,#232325);--ink:var(--fill-primary,#f1f1f3);
    --muted:#aaaeb5;--edge:var(--color-border,#535459);
    --rule:var(--color-border50,#404044);
    --hover:var(--fill-quinary,#37373b);--link:#8cbdf5;--online:#74c598;
    --alert:#f0b17a;--danger:#ff9490;--primary:#245fa7;--link-hover:#15518e;
    background:rgba(0,0,0,.40);
  }
  @media (forced-colors:active) {
    & .pb-dialog, & .pb-file-mark, & .pb-ring {border:1px solid CanvasText}
    & .pb-close::before, & .pb-close::after, & .pb-tab[aria-pressed=true]::after {background:ButtonText;forced-color-adjust:none}
  }
  @container pb (min-width:761px) {
    & .pb-metric .pb-label {
      position:absolute;clip-path:inset(50%);overflow:hidden;white-space:nowrap;width:1px;height:1px;
    }
  }
  @container pb (max-width:760px) {
    & .pb-workspace .pb-body, & .pb-workspace .pb-meta {--pad:19px;--gap:12px;--files:minmax(0,1fr) 120px 88px 62px}
    & .pb-workspace .pb-header {padding-inline:19px}
    & .pb-columns {display:none}
    & .pb-device {display:block;padding:14px 0}
    & .pb-device .pb-summary {display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:5px 18px}
    & .pb-build {text-align:end}
    & .pb-device .pb-disclosure {grid-column:3}
    & .pb-metrics {display:grid;grid-template-columns:minmax(0,1.65fr) minmax(0,1fr) minmax(0,.96fr) minmax(0,.96fr);
      align-items:start;gap:10px;margin-top:12px}
    & :is(.pb-coverage,.pb-directory,.pb-entries,.pb-sent,.pb-downloaded) {grid-area:auto}
    & .pb-directory {text-align:center}
    & .pb-group-count .pb-metrics {grid-template-columns:minmax(0,1.6fr) minmax(0,1.15fr) minmax(0,.85fr) minmax(0,.85fr)}
    & .pb-coverage {align-items:flex-start}
    & .pb-ring {margin-top:5px}
    & .pb-unreported {margin-top:8px}
    & .pb-note {padding-block:10px}
  }
  @container pb (max-width:608px) {
    & .pb-workspace .pb-body, & .pb-pager {--pad:16px;--gap:10px}
    & .pb-workspace .pb-header {padding:12px 16px 8px;flex-wrap:wrap;gap:6px 8px}
    & .pb-workspace .pb-meta {order:4;width:100%;gap:9px;margin:0}
    & .pb-reload, &[data-transfers] .pb-header .pb-close {margin-left:auto}
    & .pb-nav {gap:0 16px}
    & .pb-actions {grid-template-columns:1fr 1.25fr;gap:10px}
    & .pb-buttons {grid-column:1/-1}
    & .pb-device-details {grid-template-columns:minmax(0,1fr);gap:12px}
    & .pb-metrics {grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) minmax(0,.9fr) minmax(0,.9fr);gap:6px}
    & .pb-coverage {gap:6px}
    & .pb-file-cols {display:none}
    & .pb-file-row {grid-template-columns:1fr auto;gap:9px 10px}
    & .pb-file-main {grid-column:1/-1}
    & .pb-gap-by {grid-column:1;padding:0 0 0 44px;display:flex;align-items:baseline;flex-wrap:wrap;gap:0 7px}
    & .pb-person-label {position:static;clip-path:none;width:auto;height:auto;font-size:12px;color:var(--muted)}
    & .pb-gap-date {grid-column:1;grid-row:3;padding:0 0 0 44px;margin-top:-7px;color:var(--muted)}
    & .pb-locate {grid-area:2/2;margin-top:0}
  }
  @container pb (max-width:500px) {
    & .pb-nav {gap:0 16px}
    & .pb-nav .pb-tab {font-size:13px;min-height:34px;height:34px;gap:4px}
    & .pb-metrics, & .pb-group-count .pb-metrics {grid-template-columns:1.6fr 1fr;gap:10px 16px;align-items:center}
    & .pb-coverage {gap:8px}
    & :is(.pb-sent,.pb-downloaded,.pb-directory) {text-align:start}
    & .pb-disclosure {padding:3px 2px}
    & .pb-device .pb-summary {grid-template-columns:1fr auto;gap:3px 8px}
    & .pb-build {grid-area:2 / 1 / 3 / -1;display:flex;gap:8px;flex-wrap:wrap;text-align:start}
    & .pb-device .pb-disclosure {grid-column:2}
    & .pb-options, & .pb-actions {grid-template-columns:1fr;gap:10px}
    & .pb-footer .pb-primary {width:100%}
    & .pb-pager {gap:4px 6px}
    & .pb-identity .pb-person .pb-hint {flex-basis:100%}
  }
  @container pb (max-width:428px) {
    & .pb-nav {display:flex;gap:0 12px}
    & .pb-nav:has([data-page=gaps])::after {content:"";order:1;flex:1 1 100%;height:0}
    & .pb-nav :is([data-page=policy],[data-page=clients]) {order:2}
    & .pb-version-head .pb-hint:last-child {margin-left:0}
  }
  @media (max-width:390px) {
    --pad:16px;
    & .pb-dialog {max-width:calc(100vw - 12px);max-height:93vh}
    &.pb-list-modal {padding-top:3vh}
  }
  @media (max-height:390px) {
    &.pb-list-modal {padding-top:3vh}
    & .pb-workspace {display:block;overflow-y:auto}
    & .pb-workspace .pb-body, & .pb-content {display:block;overflow:visible}
  }
}
`;
