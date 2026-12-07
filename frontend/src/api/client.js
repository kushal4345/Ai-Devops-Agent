import axios from 'axios';

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:3000';

export const apiClient = axios.create({
  baseURL: `${BACKEND_URL}/api`,
  withCredentials: true, // Crucial for sending/receiving the HttpOnly refresh token cookie
});

// Response interceptor to handle automatic token refresh
apiClient.interceptors.response.use(
  (response) => {
    return response;
  },
  async (error) => {
    const originalRequest = error.config;

    // If error is 401 (Unauthorized) and we haven't retried yet
    if (error.response?.status === 401 && !originalRequest._retry) {
      originalRequest._retry = true;

      try {
        // Attempt to refresh the token using the HttpOnly cookie
        const res = await axios.post(`${BACKEND_URL}/api/auth/refresh`, {}, {
          withCredentials: true
        });

        const newAccessToken = res.data.accessToken;

        apiClient.defaults.headers.common['Authorization'] = `Bearer ${newAccessToken}`;
        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers['Authorization'] = `Bearer ${newAccessToken}`;

        return apiClient(originalRequest);
        
      } catch (refreshError) {
        // Refresh failed (e.g., token expired or revoked).
        // The user needs to log in again.
        console.error('Session expired. Please log in again.');
        // Event can be dispatched here to clear context, or AuthContext handles it.
        window.dispatchEvent(new Event('auth:unauthorized'));
        return Promise.reject(refreshError);
      }
    }

    return Promise.reject(error);
  }
);
