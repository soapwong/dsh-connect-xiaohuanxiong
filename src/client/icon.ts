import { createElement as h } from 'react'
import type { CSSProperties, JSX } from 'react'

const SVG_SOURCE = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">',
  '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">',
  '<stop offset="0%" stop-color="#222a44"/><stop offset="100%" stop-color="#12182a"/></linearGradient></defs>',
  '<rect x="6" y="6" width="116" height="116" rx="28" fill="url(#bg)" stroke="#f5923e" stroke-opacity="0.38" stroke-width="2"/>',
  '<circle cx="34" cy="34" r="17" fill="#d97736"/><circle cx="94" cy="34" r="17" fill="#d97736"/>',
  '<circle cx="35" cy="35" r="9.5" fill="#fdecd6"/><circle cx="93" cy="35" r="9.5" fill="#fdecd6"/>',
  '<ellipse cx="64" cy="68" rx="42" ry="37" fill="#ea863f"/>',
  '<ellipse cx="43" cy="74" rx="21" ry="17" transform="rotate(-10 43 74)" fill="#fef4e8"/>',
  '<ellipse cx="85" cy="74" rx="21" ry="17" transform="rotate(10 85 74)" fill="#fef4e8"/>',
  '<ellipse cx="64" cy="80" rx="22" ry="17" fill="#fef4e8"/>',
  '<ellipse cx="44" cy="65" rx="16.5" ry="11.5" transform="rotate(-12 44 65)" fill="#2b2430"/>',
  '<ellipse cx="84" cy="65" rx="16.5" ry="11.5" transform="rotate(12 84 65)" fill="#2b2430"/>',
  '<circle cx="49" cy="51" r="3.2" fill="#fef4e8"/><circle cx="79" cy="51" r="3.2" fill="#fef4e8"/>',
  '<circle cx="46" cy="65" r="5.8" fill="#ffffff"/><circle cx="82" cy="65" r="5.8" fill="#ffffff"/>',
  '<circle cx="47" cy="65.5" r="3.3" fill="#14121a"/><circle cx="81" cy="65.5" r="3.3" fill="#14121a"/>',
  '<circle cx="48.5" cy="63.8" r="1.4" fill="#ffffff"/><circle cx="82.5" cy="63.8" r="1.4" fill="#ffffff"/>',
  '<ellipse cx="64" cy="77" rx="13" ry="10" fill="#fffaf4"/>',
  '<ellipse cx="64" cy="74" rx="5.5" ry="4" fill="#2b2430"/>',
  '<path d="M56.5 80.5a4 4 0 0 0 7.5 0a4 4 0 0 0 7.5 0" fill="none" stroke="#44363e" stroke-width="2.2" stroke-linecap="round"/>',
  '</svg>',
].join('')

export const XIAOHUANXIONG_PLUGIN_ICON = `data:image/svg+xml;utf8,${encodeURIComponent(SVG_SOURCE)}`

export function PluginIcon(props: {
  size?: number
  className?: string
  style?: CSSProperties
}): JSX.Element {
  const edge = props.size ?? 16
  return h('img', {
    src: XIAOHUANXIONG_PLUGIN_ICON,
    alt: '',
    'aria-hidden': true,
    width: edge,
    height: edge,
    className: props.className,
    style: { flexShrink: 0, display: 'block', ...props.style },
  })
}
