'use strict';
/* The way into the web terminal, for the pages that offer it next to the Windows app.
   Who may see it is decided in api/account.js (webTerminal: the address, or null) from the switch in
   EIMC-Admin -> Releases & access and the customer's plan. Nothing here opens anything by itself. */
export const WEB_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-6"/><path d="M15.5 4H20v4.5M20 4l-7 7M8 16.5v-3M12 16.5v-1.5M16 16.5v-4"/></svg>';

/** The Windows installer is of no use here: a phone, a tablet or a Mac. */
export const notWindows = () => !/Windows/i.test(navigator.userAgent);

const attr = v => String(v).replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[c]));

/** The button. `cls`: extra classes, e.g. "btn-gold btn-block". */
export const webButton = (href, cls = '') => `<a class="btn btn-web ${cls}" href="${attr(href)}" target="_blank" rel="noopener">${WEB_ICON}Open in browser</a>`;

/** The two ways in, the useful one first. Without a web address only the Windows one is left. */
export function ways(href, { block = false, gold = true } = {}) {
  const b = block ? ' btn-block' : '', first = notWindows();
  const win = (main) => `<a class="btn${main ? ' btn-gold' : ''}${b}" href="download.html">${href ? 'Download for Windows' : 'Download the terminal'}</a>`;
  if (!href) return win(false);
  return first ? webButton(href, `${gold ? 'btn-gold' : ''}${b}`) + win(false) : win(gold) + webButton(href, b);
}

/** One short line under the two ways. */
export const waysNote = (seats = 1) => `Open in browser works on a phone, a Mac or any computer: sign in there with this account. Your plan runs on ${
  seats === 1 ? 'one device at a time, so a phone and a PC count as two' : `${seats} devices at a time`}.`;
