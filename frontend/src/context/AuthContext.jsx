import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  apiClient,
  BACKEND_URL,
  getStoredAccessToken,
  getStoredRefreshToken,
  setStoredTokens,
  clearStoredTokens,
  isJwtValid,
  refreshAccessToken,
} from '../api/client';

const AuthContext = createContext();

export const useAuth = () => useContext(AuthContext);

// Deduplicate one-time OAuth code exchanges across React StrictMode double-effects
let pendingAuthCode = null;
const exchangePromiseByCode = new Map();

const exchangeAuthCodeOnce = (code) => {
  if (!exchangePromiseByCode.has(code)) {
    const p = apiClient
      .post('/auth/exchange', { code })
      .then((res) => res.data)
      .finally(() => {
        if (pendingAuthCode === code) pendingAuthCode = null;
        setTimeout(() => exchangePromiseByCode.delete(code), 30000);
      });
    exchangePromiseByCode.set(code, p);
  }
  return exchangePromiseByCode.get(code);
};

export const AuthProvider = ({ children }) => {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const [accessToken, setAccessToken] = useState(() => {
    const saved = getStoredAccessToken();
    return isJwtValid(saved) ? saved : null;
  });
  const [isAuthenticated, setIsAuthenticated] = useState(() => isJwtValid(getStoredAccessToken()));
  const [isLoading, setIsLoading] = useState(true);

  // Initialize once on boot: Exchange OAuth code, restore cached token, or refresh session
  useEffect(() => {
    let active = true;

    const initializeAuth = async () => {
      const urlParams = new URLSearchParams(window.location.search);
      const urlAuthCode = urlParams.get('auth_code');
      const legacyToken = urlParams.get('access_token');

      if (urlAuthCode) {
        pendingAuthCode = urlAuthCode;
        window.history.replaceState({}, document.title, window.location.pathname);
      }

      const authCode = urlAuthCode || pendingAuthCode;

      // 1A. Modern OAuth callback: swap one-time auth_code for { accessToken, refreshToken }
      if (authCode) {
        try {
          const data = await exchangeAuthCodeOnce(authCode);
          if (!active) return;
          if (data?.accessToken) {
            setStoredTokens({
              accessToken: data.accessToken,
              refreshToken: data.refreshToken,
            });
            apiClient.defaults.headers.common['Authorization'] = `Bearer ${data.accessToken}`;
            setAccessToken(data.accessToken);
            setIsAuthenticated(true);
            setIsLoading(false);
            // SPA navigation — preserves React state & works even when third-party cookies are blocked!
            navigateRef.current('/dashboard', { replace: true });
            return;
          }
        } catch (err) {
          console.error('OAuth code exchange failed:', err);
          if (!active) return;
          clearStoredTokens();
          setAccessToken(null);
          setIsAuthenticated(false);
          setIsLoading(false);
          return;
        }
      }

      // 1B. Backward compatibility if backend redirected with ?access_token=
      if (legacyToken) {
        window.history.replaceState({}, document.title, window.location.pathname);
        setStoredTokens({ accessToken: legacyToken });
        apiClient.defaults.headers.common['Authorization'] = `Bearer ${legacyToken}`;
        setAccessToken(legacyToken);
        setIsAuthenticated(true);
        setIsLoading(false);
        navigateRef.current('/dashboard', { replace: true });
        return;
      }

      // 2. If we already have a non-expired access token in sessionStorage, restore immediately
      const cachedAccess = getStoredAccessToken();
      if (isJwtValid(cachedAccess)) {
        apiClient.defaults.headers.common['Authorization'] = `Bearer ${cachedAccess}`;
        setAccessToken(cachedAccess);
        setIsAuthenticated(true);
        setIsLoading(false);
        return;
      }

      // 3. Otherwise refresh silently (uses BOTH HttpOnly cookie and stored refreshToken fallback)
      try {
        const newAccess = await refreshAccessToken();
        if (!active) return;
        setAccessToken(newAccess);
        setIsAuthenticated(true);
      } catch {
        if (!active) return;
        clearStoredTokens();
        delete apiClient.defaults.headers.common['Authorization'];
        setAccessToken(null);
        setIsAuthenticated(false);
      } finally {
        if (active) setIsLoading(false);
      }
    };

    initializeAuth();

    const handleUnauthorized = () => {
      clearStoredTokens();
      delete apiClient.defaults.headers.common['Authorization'];
      setAccessToken(null);
      setIsAuthenticated(false);
    };

    window.addEventListener('auth:unauthorized', handleUnauthorized);
    return () => {
      active = false;
      window.removeEventListener('auth:unauthorized', handleUnauthorized);
    };
  }, []);

  // Keep Axios default header synced with state
  useEffect(() => {
    if (accessToken) {
      apiClient.defaults.headers.common['Authorization'] = `Bearer ${accessToken}`;
    } else {
      delete apiClient.defaults.headers.common['Authorization'];
    }
  }, [accessToken]);

  const login = () => {
    window.location.href = `${BACKEND_URL}/api/auth/github`;
  };

  const logout = async () => {
    const storedRefresh = getStoredRefreshToken();
    try {
      await apiClient.post('/auth/logout', storedRefresh ? { refreshToken: storedRefresh } : {});
    } catch (err) {
      console.error('Logout failed on server', err);
    } finally {
      clearStoredTokens();
      delete apiClient.defaults.headers.common['Authorization'];
      setAccessToken(null);
      setIsAuthenticated(false);
      navigateRef.current('/', { replace: true });
    }
  };

  return (
    <AuthContext.Provider value={{ isAuthenticated, isLoading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
};
