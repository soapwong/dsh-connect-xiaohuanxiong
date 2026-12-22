/**
 * Shared idempotent CSS injection for Xiaohuanxiong browser UI surfaces
 * (Model label, Composer points popover, Turn points footer, Settings card).
 *
 * Uses DSH `--dsw-alias-*` tokens with crisp dark/light fallbacks so every
 * surface blends into the host theme without hard-depending on optional
 * `@deepseek-ai/dsh-client-ui-primitives`.
 */

export function injectPluginStyle(id: string, css: string): void {
  if (typeof document === 'undefined') return
  try {
    if (document.querySelector(`style[data-plugin-css="${id}"]`)) return
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-connect-xiaohuanxiong'
    tag.dataset.pluginCss = id
    tag.textContent = css
    document.head.appendChild(tag)
  } catch {
    // Non-DOM or restricted document head: inline fallback still keeps content readable
  }
}

export const XIAOHUANXIONG_MODEL_LABEL_CSS = `
.dsm-xhx-model-label{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%}
.dsm-xhx-model-label-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xhx-model-label-rate{flex:none;font-size:11px;line-height:15px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#9aa0a8);white-space:nowrap}
.dsm-xhx-model-label-promo{flex:none;display:inline-flex;align-items:center;padding:0 5px;border-radius:5px;font-size:10px;line-height:16px;font-weight:600;white-space:nowrap;max-width:96px;overflow:hidden;text-overflow:ellipsis}
.dsm-xhx-model-label-promo-free{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 14%,transparent);color:var(--dsw-alias-state-success-primary,#10b981)}
.dsm-xhx-model-label-promo-discount{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 14%,transparent);color:var(--dsw-alias-state-warn-primary,#d97706)}
.dsm-xhx-model-label-host-badge{flex:none;display:inline-flex;align-items:center;padding:0 6px;border-radius:5px;font-size:11px;line-height:16px;font-weight:500;white-space:nowrap}
`

export const XIAOHUANXIONG_COMPOSER_CSS = `
.dsm-xhx-composer-points{display:inline-flex;align-items:center;min-width:0}
.dsm-xhx-composer-trigger{
  appearance:none;display:inline-flex;align-items:center;gap:4px;
  padding:2px 7px;border:0;border-radius:6px;background:transparent;
  font:inherit;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#9aa0a8);
  white-space:nowrap;cursor:pointer;font-variant-numeric:tabular-nums;
}
.dsm-xhx-composer-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,inherit)}
.dsm-xhx-composer-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#ea863f);outline-offset:1px}
.dsm-xhx-composer-trigger-warn{
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 16%,transparent);
  color:var(--dsw-alias-state-warn-primary,#d97706);
  font-weight:600;
}
.dsm-xhx-composer-trigger-warn:hover{
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 24%,transparent);
  color:var(--dsw-alias-state-warn-primary,#d97706);
}
.dsm-xhx-composer-trigger-expiring{
  font-size:10px;line-height:14px;padding:0 4px;border-radius:4px;
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 16%,transparent);
  color:var(--dsw-alias-state-warn-primary,#d97706);
}
.dsm-xhx-composer-panel{
  position:fixed;z-index:1100;box-sizing:border-box;
  width:min(316px,calc(100vw - 24px));padding:12px;
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));
  border-radius:var(--dsw-radius-lg,12px);
  background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-2,#1f2128));
  box-shadow:var(--dsw-elevation-prominent,0 8px 32px rgba(0,0,0,.28));
  backdrop-filter:var(--dsw-menu-backdrop-filter,none);
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0);
}
.dsm-xhx-composer-panel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.dsm-xhx-composer-panel-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#f1f5f9);white-space:nowrap}
.dsm-xhx-composer-panel-actions{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.dsm-xhx-composer-panel-btn{
  appearance:none;display:inline-flex;align-items:center;gap:4px;
  padding:2px 8px;border:1px solid var(--dsw-alias-border-l2,rgba(148,163,184,.3));
  border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#c6c9d0);
  font:inherit;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap;
}
.dsm-xhx-composer-panel-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#f1f5f9)}
.dsm-xhx-composer-panel-btn:disabled{opacity:.55;cursor:default}
.dsm-xhx-composer-table{width:100%;border-collapse:collapse;font-size:12px;line-height:18px}
.dsm-xhx-composer-table thead th{
  padding:0 0 6px;font-size:11px;font-weight:500;text-align:left;
  color:var(--dsw-alias-label-tertiary,#9aa0a8);
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
}
.dsm-xhx-composer-table tbody td,.dsm-xhx-composer-table tbody th{padding:4px 0;vertical-align:middle}
.dsm-xhx-composer-table tbody th{font-weight:400;text-align:left}
.dsm-xhx-composer-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--dsw-alias-label-primary,#f1f5f9)}
.dsm-xhx-composer-pts-sub{display:block;font-size:10px;line-height:14px;font-weight:400;color:var(--dsw-alias-label-tertiary,#9aa0a8)}
.dsm-xhx-composer-row-active .dsm-xhx-composer-num{font-weight:600}
.dsm-xhx-composer-switch{
  appearance:none;display:flex;align-items:center;gap:7px;width:100%;
  padding:4px 6px;margin-left:-6px;border:0;border-radius:6px;background:transparent;
  color:inherit;font:inherit;font-size:12px;text-align:left;cursor:pointer;
}
.dsm-xhx-composer-switch:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dsm-xhx-composer-switch:disabled{cursor:default}
.dsm-xhx-composer-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-dimmed,rgba(148,163,184,.5))}
.dsm-xhx-composer-dot-active{background:var(--dsw-alias-state-success-primary,#10b981)}
.dsm-xhx-composer-dot-warn{background:var(--dsw-alias-state-warn-primary,#f59e0b)}
.dsm-xhx-composer-dot-err{background:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-xhx-composer-who{display:flex;flex-direction:column;min-width:0;gap:1px}
.dsm-xhx-composer-name{color:var(--dsw-alias-label-primary,#f1f5f9);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xhx-composer-sub{font-size:11px;line-height:14px;color:var(--dsw-alias-label-tertiary,#9aa0a8);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-xhx-composer-active-tag{color:var(--dsw-alias-state-success-primary,#10b981)}
.dsm-xhx-composer-health-row{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:2px}
.dsm-xhx-composer-health{
  display:inline-flex;align-items:center;padding:0 5px;border-radius:999px;
  font-size:10px;line-height:14px;font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;
}
.dsm-xhx-composer-health-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#10b981) 14%,transparent);color:var(--dsw-alias-state-success-primary,#10b981)}
.dsm-xhx-composer-health-warn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 16%,transparent);color:var(--dsw-alias-state-warn-primary,#d97706)}
.dsm-xhx-composer-health-err{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 16%,transparent);color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-xhx-composer-warn-box{
  margin-bottom:8px;padding:7px 9px;border-radius:8px;
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 12%,transparent);
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 28%,transparent);
  display:flex;flex-direction:column;gap:6px;
}
.dsm-xhx-composer-quick-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dsm-xhx-composer-btn-primary{
  appearance:none;display:inline-flex;align-items:center;gap:4px;
  padding:2px 8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 45%,transparent);
  border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 18%,transparent);
  color:var(--dsw-alias-state-warn-primary,#d97706);
  font:inherit;font-size:11px;line-height:16px;font-weight:600;cursor:pointer;white-space:nowrap;
}
.dsm-xhx-composer-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 26%,transparent)}
.dsm-xhx-composer-btn-primary:disabled{opacity:.55;cursor:default}
.dsm-xhx-composer-foot{
  display:flex;align-items:center;justify-content:space-between;gap:8px;
  margin-top:8px;padding-top:7px;
  border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
  font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a8);
}
.dsm-xhx-composer-foot a{color:var(--dsw-alias-brand-primary,#ea863f);text-decoration:none}
.dsm-xhx-composer-foot a:hover{text-decoration:underline}
.dsm-xhx-composer-error{margin:6px 0 0;font-size:11px;line-height:15px;color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-xhx-composer-empty{margin:4px 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#9aa0a8)}
`

export const XIAOHUANXIONG_TURN_POINTS_CSS = `
.dsm-xhx-turn-points{
  display:inline-flex;align-items:center;padding:0 5px;
  font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;
  color:var(--dsw-alias-label-tertiary,#9aa0a8);white-space:nowrap;user-select:none;
}
`
