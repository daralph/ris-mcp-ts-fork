/**
 * User-Agent for requests to the RIS OGD interface.
 *
 * The RIS operator asks API users to identify themselves with an application
 * name plus a contact address (OGD FAQ, https://www.ris.bka.gv.at/UI/Ogd.aspx),
 * so that they can be reached before an IP is blocked. The operator of a
 * deployment sets the contact in `RIS_CONTACT`; it is deliberately not
 * hard-coded, because this repository is public. Without it the header still
 * names the project and its URL.
 */

import { VERSION } from './version.js';

export const PROJECT_URL = 'https://github.com/daralph/ris-mcp-ts-fork';

export function getUserAgent(env: NodeJS.ProcessEnv = process.env): string {
  // Header values must stay printable ASCII; anything else is dropped rather
  // than letting a stray newline or umlaut make fetch reject every request.
  const contact = (env.RIS_CONTACT ?? '').replace(/[^\x20-\x7e]/g, '').trim();
  const product = `ris-mcp-ts-fork/${VERSION}`;
  return contact === ''
    ? `${product} (+${PROJECT_URL})`
    : `${product} (contact: ${contact}; +${PROJECT_URL})`;
}
