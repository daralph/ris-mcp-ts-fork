/**
 * User-Agent for requests to the RIS OGD interface.
 *
 * The RIS operator asks API users who exceed manual use to announce themselves
 * by mail and recommends an application name plus a contact address as
 * User-Agent (OGD FAQ, https://www.ris.bka.gv.at/UI/Ogd.aspx). Sending both is
 * cheap courtesy below that threshold too: the RIS can see who is calling and
 * reach them before blocking an IP. The operator of a deployment sets
 * `RIS_APP_NAME` (the system the requests come from, for example the name of
 * the chat service) and `RIS_CONTACT`; both are
 * deliberately not hard-coded, because this repository is public. Without them
 * the header still names the project and its URL.
 */

import { VERSION } from './version.js';

export const PROJECT_URL = 'https://github.com/daralph/ris-mcp-ts-fork';

// Header values must stay printable ASCII; anything else is dropped rather
// than letting a stray newline or umlaut make fetch reject every request.
function headerValue(raw: string | undefined): string {
  return (raw ?? '')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/[;()]/g, '')
    .trim();
}

export function getUserAgent(env: NodeJS.ProcessEnv = process.env): string {
  const app = headerValue(env.RIS_APP_NAME);
  const contact = headerValue(env.RIS_CONTACT);
  const product = `ris-mcp-ts-fork/${VERSION}`;
  const parts = [
    ...(app === '' ? [] : [`app: ${app}`]),
    ...(contact === '' ? [] : [`contact: ${contact}`]),
    `+${PROJECT_URL}`,
  ];
  return `${product} (${parts.join('; ')})`;
}
