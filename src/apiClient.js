import './fetch';
import { version as cliVersion } from '../package.json';

const delay = t => new Promise(resolve => setTimeout(resolve, t));

const RETRY_STATUS = [429, 500, 502, 503, 504];

// A stream body can only be sent once; pass a function that returns a new stream per attempt.
async function retryableFetch(url, {
  maxRetries, maxRetryDelay, verbose, body, ...options
}) {
  for (let attempt = 0; ; attempt++) {
    let result;
    let error;

    try {
      result = await fetch(url, { ...options, body: typeof body === 'function' ? body() : body });
    } catch (err) {
      error = err;
    }

    const errorCode = error !== undefined && ((error.cause && error.cause.code) || error.code);
    const retryable = error !== undefined
      ? Boolean(errorCode) && errorCode !== 'ERR_INVALID_URL'
      : RETRY_STATUS.includes(result.status);
    if (!retryable || attempt >= maxRetries) {
      if (error !== undefined) {
        throw error;
      }
      return result;
    }

    const jitterMs = Math.round(Math.random() * 1000);
    const waitMs = Math.min(maxRetryDelay, Math.pow(2, attempt) * 1000) + jitterMs;

    if (verbose) {
      // Signed upload URLs carry credentials in the query string.
      const { origin, pathname } = new URL(url);
      const reason = error !== undefined
        ? (error.cause && (error.cause.message || error.cause.code)) || error.code
        : `HTTP ${result.status}`;
      console.warn(`Request to ${origin}${pathname} failed (${reason}), retrying in ${(waitMs / 1000).toFixed(1)}s (retry ${attempt + 1} of ${maxRetries})`);
    }

    await delay(waitMs);
  }
}

class ApiClient {
  constructor({
    apikey,
    apihost = 'https://api.logrocket.com',
    maxRetries = 3,
    maxRetryDelay = 30000,
    verbose = false,
  }) {
    this.apikey = apikey;
    this.apihost = apihost;
    this.retry = { maxRetries, maxRetryDelay, verbose };
  }

  get headers() {
    return {
      Authorization: `Token ${this.apikey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-LogRocket-Cli-Version': cliVersion,
    };
  }

  _urlFor(path) {
    const parts = this.apikey.split(':');

    let orgSlug;
    let appSlug;
    if (parts.length === 4) {
      [, orgSlug, appSlug] = parts;
    } else if (parts.length === 3) {
      [orgSlug, appSlug] = parts;
    } else {
      throw new Error(
        'Invalid API key format: expected org:app:secret or pat:org:app:secret',
      );
    }

    return `${this.apihost}/v1/orgs/${orgSlug}/apps/${appSlug}/${path}/`;
  }

  async _makeRequest({ url, data }) {
    return retryableFetch(this._urlFor(url), {
      ...this.retry,
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(data),
      duplex: 'half',
    });
  }

  async checkStatus() {
    const res = await retryableFetch(`${this.apihost}/cli/status/`, {
      ...this.retry,
      headers: this.headers,
    });

    if (res.status === 204) {
      return;
    }

    let data;

    try {
      data = await res.json();
    } catch (err) {
      console.error(`Could not verify CLI status (HTTP ${res.status}). Check your network connection and reinstall the LogRocket CLI if the problem persists.`);
      process.exit(1);
    }

    if (!res.ok) {
      console.error(data.message);
      process.exit(1);
    } else {
      console.info(data.message);
    }
  }

  async createRelease({ version }) {
    return this._makeRequest({
      url: 'releases',
      data: { version },
    });
  }

  async uploadFile({ contents, data, url }) {
    const res = await this._makeRequest({ url, data });
    if (!res.ok) {
      return res;
    }

    const fileData = await res.json();
    const gcloudUrl = fileData.signed_url;

    if (!gcloudUrl) {
      throw new Error(`Could not get upload url for: ${data.filepath}`);
    }

    const result = await retryableFetch(gcloudUrl, {
      ...this.retry,
      method: 'PUT',
      body: contents,
      duplex: 'half',
    });

    // The release-artifacts endpoint stores files by path and tracks no upload
    // state, so only named artifacts have anything to confirm.
    if (!result.ok || !fileData.name) {
      return result;
    }

    const confirmation = await this._confirmUpload({ name: fileData.name, url });

    // An older API has no confirm endpoint, so the upload itself is all there is.
    if (confirmation.status === 404) {
      result.confirmUnsupported = true;
      return result;
    }

    if (!confirmation.ok) {
      confirmation.confirmFailed = true;
    }

    return confirmation;
  }

  // Without this, deployments that get no storage bucket notification have nothing
  // telling them the upload finished, and the artifact stays pending forever.
  async _confirmUpload({ name, url }) {
    return retryableFetch(this._urlFor(`${url}/${encodeURIComponent(name)}/confirm`), {
      ...this.retry,
      method: 'POST',
      headers: this.headers,
    });
  }
}

export function apiClient(config) {
  return new ApiClient(config);
}
