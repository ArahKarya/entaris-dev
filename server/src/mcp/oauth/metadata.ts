// The addresses of the OAuth layer and the two documents a client finds them with (RFC 9728, RFC 8414).

import { logger } from '../../lib/logger';
import { AIRA_FEATURES, publicOrigin } from '../../services/airaFeatures';
import { isAiraOn } from '../../services/airaKillSwitch';
import { isAiraFeatureOn } from '../../services/airaSwitches';
import { OAUTH_SCOPES } from './constants';

export interface OauthAddresses {
  /** The public address of this installation, never taken from a request. */
  issuer: string;
  /** The /mcp endpoint a permission is for. */
  resource: string;
}

/** Whether this version can switch the feature on at all. Asks no database, so anonymous requests cost nothing while it cannot. */
export const isOauthInstalled = (): boolean => AIRA_FEATURES.cloud_oauth.installed;

/** The addresses while the feature is on; null when it is off or cannot be read. /mcp asks the kill switch itself. */
export async function cloudAddresses(): Promise<OauthAddresses | null> {
  if (!isOauthInstalled() || !(await isAiraFeatureOn('cloud_oauth'))) return null;
  const issuer = publicOrigin();
  return issuer ? { issuer, resource: `${issuer}/mcp` } : null;
}

/** The addresses while cloud clients may connect; null when the feature or AIRA is off, or cannot be read. */
export async function activeOauth(): Promise<OauthAddresses | null> {
  try {
    const addresses = await cloudAddresses();
    return addresses && (await isAiraOn()) ? addresses : null;
  } catch (err) {
    logger.error({ err }, 'OAuth: keadaan fitur tidak terbaca, dianggap mati');
    return null;
  }
}

/** For the 401 of /mcp (RFC 9728): where a client learns how to ask for permission. */
export const resourceMetadataUrl = ({ issuer }: OauthAddresses): string => `${issuer}/.well-known/oauth-protected-resource/mcp`;

export const protectedResourceMetadata = ({ issuer, resource }: OauthAddresses) => ({
  resource,
  authorization_servers: [issuer],
  scopes_supported: OAUTH_SCOPES,
  bearer_methods_supported: ['header'],
  resource_name: 'Entaris',
});

/** Public clients only, so PKCE is the one proof there is and `plain` is not offered. */
export const authorizationServerMetadata = ({ issuer }: OauthAddresses) => ({
  issuer,
  authorization_endpoint: `${issuer}/oauth/authorize`,
  token_endpoint: `${issuer}/oauth/token`,
  registration_endpoint: `${issuer}/oauth/register`,
  revocation_endpoint: `${issuer}/oauth/revoke`,
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  scopes_supported: OAUTH_SCOPES,
  authorization_response_iss_parameter_supported: true,
});
