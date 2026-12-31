import axios from 'axios';

export const BACKEND_URL = (import.meta.env.VITE_BACKEND_URL || 'http://localhost:3000').replace(/\/+$/, '');

const ACCESS_TOKEN_KEY = 'autoops_access_token';
const REFRESH_TOKEN_KEY = 'autoops_refresh_token';

export const getStoredAccessToken = () => {
  try {
    return window.sessionStorage.getItem(ACCESS_TOKEN_KEY) || null;
  } catch {
    return null;
  }
};

export const getStoredRefreshToken = () => {
  try {
    return window.localStorage.getItem(REFRESH_TOKEN_KEY) || null;
  } catch {
    return null;
  }
};

export const setStoredTokens = ({ accessToken, refreshToken } = {}) => {
  try {
    if (accessToken) {
      window.sessionStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
    }
    if (refreshToken) {
      window.localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
    }
  } catch {
    // Storage may be disabled in strict private modes; in-memory header still works
  }
};

export const clearStoredTokens = () => {
  try {
    window.sessionStorage.removeItem(ACCESS_TOKEN_KEY);
    window.localStorage.removeItem(REFRESH_TOKEN_KEY);
  } catch {
    // Ignore storage cleanup errors
  }
};

export const isJwtValid = (token, bufferSeconds = 30) => {
  if (!token || typeof token !== 'string') return false;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64));
    if (!payload.exp) return true;
    return payload.exp * 1000 > Date.now() + bufferSeconds * 1000;
  } catch {
    return false;
  }
};

export const apiClient = axios.create({
  baseURL: `${BACKEND_URL}/api`,
  withCredentials: true, // Send HttpOnly refresh token cookie when browser permits
});

// Hydrate Authorization header immediately if we already have a valid access token in sessionStorage
const initialAccessToken = getStoredAccessToken();
if (isJwtValid(initialAccessToken)) {
  apiClient.defaults.headers.common['Authorization'] = `Bearer ${initialAccessToken}`;
}

let inFlightRefreshPromise = null;

export const refreshAccessToken = async () => {
  if (inFlightRefreshPromise) return inFlightRefreshPromise;

  inFlightRefreshPromise = (async () => {
    const storedRefresh = getStoredRefreshToken();
    const body = storedRefresh ? { refreshToken: storedRefresh } : {};
    const res = await axios.post(`${BACKEND_URL}/api/auth/refresh`, body, {
      withCredentials: true,
    });
    const newAccessToken = res.data?.accessToken;
    if (!newAccessToken) {
      throw new Error('Refresh response missing accessToken');
    }
    setStoredTokens({ accessToken: newAccessToken });
    apiClient.defaults.headers.common['Authorization'] = `Bearer ${newAccessToken}`;
    return newAccessToken;
  })().finally(() => {
    inFlightRefreshPromise = null;
  });

  return inFlightRefreshPromise;
};

// Response interceptor to handle automatic token refresh without infinite loops
apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config || {};
    const reqUrl = String(originalRequest.url || '');

    // Never retry auth endpoints themselves (prevents duplicate refresh loops)
    const isAuthEndpoint =
      reqUrl.includes('/auth/refresh') ||
      reqUrl.includes('/auth/exchange') ||
      reqUrl.includes('/auth/logout');

    // If GitHub itself revoked the user's OAuth token, force re-login immediately
    if (error.response?.status === 401 && error.response?.data?.code === 'GITHUB_TOKEN_INVALID') {
      clearStoredTokens();
      delete apiClient.defaults.headers.common['Authorization'];
      window.dispatchEvent(new Event('auth:unauthorized'));
      return Promise.reject(error);
    }

    if (error.response?.status === 401 && !originalRequest._retry && !isAuthEndpoint) {
      originalRequest._retry = true;

      try {
        const newAccessToken = await refreshAccessToken();
        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers['Authorization'] = `Bearer ${newAccessToken}`;
        return apiClient(originalRequest);
      } catch (refreshError) {
        clearStoredTokens();
        delete apiClient.defaults.headers.common['Authorization'];
        window.dispatchEvent(new Event('auth:unauthorized'));
        return Promise.reject(refreshError);
      }
    }

    return Promise.reject(error);
  }
);
