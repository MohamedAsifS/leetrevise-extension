/**
 * Explicit environment configuration for the LeetRevise extension.
 * Switch ENV between "development" (local FastAPI) and "production" (Cloudflare Tunnel + ECS).
 */
export const ENV = "production";

export const CONFIG_BY_ENV = {
  development: {
    API_BASE_URL: "http://localhost:8000",
  },
  production: {
    API_BASE_URL: "https://leetreviseb.mohamedasifs.tech",
  },
};

/**
 * Resolve the backend API base URL for an explicit environment name.
 *
 * @param {string} envName - Target environment name ("development" or "production").
 * @returns {string} Base URL without a trailing slash.
 */
export function resolveApiBaseUrl(envName) {
  // Step 1: Fail closed on unknown environment names instead of silently falling back.
  // Why: Prevents accidental local builds talking to production or vice versa.
  if (!Object.prototype.hasOwnProperty.call(CONFIG_BY_ENV, envName)) {
    throw new Error(`Invalid LeetRevise ENV: ${envName}`);
  }
  return CONFIG_BY_ENV[envName].API_BASE_URL;
}

export const API_BASE_URL = resolveApiBaseUrl(ENV);
