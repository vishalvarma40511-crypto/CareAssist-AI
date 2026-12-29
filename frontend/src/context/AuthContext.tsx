import React, { createContext, useContext, useState, useEffect } from 'react';

export interface User {
  id: string;
  email: string;
  role: 'patient' | 'doctor' | 'admin';
  name: string;
  phone?: string;
  age?: number;
  gender?: string;
  height?: number;
  weight?: number;
  pregnancyStatus?: boolean;
  isVerified: boolean;
  doctorProfile?: {
    specialty: string;
    license_number: string;
    bio?: string;
    clinic_address?: string;
    consultation_fee: number;
    is_verified: boolean;
  };
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  updateUser: (user: Partial<User>) => void;
  isLoading: boolean;
  apiBase: string;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const isLocalHost =
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === '::1' ||
    /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(window.location.hostname);

  const rawEnvApiBase = (import.meta.env.VITE_API_BASE_URL || '').trim();
  const normalizeApiBase = (url: string) => {
    let clean = url.trim().replace(/\/+$/, '');
    // Repair common typos like ".onrender.com.api" -> ".onrender.com/api"
    if (/\.onrender\.com\.api$/i.test(clean) || /\.[a-z]{2,}\.api$/i.test(clean)) {
      clean = clean.replace(/\.api$/i, '/api');
    }
    if (!clean.endsWith('/api')) {
      clean = `${clean}/api`;
    }
    return clean;
  };

  const apiBase = rawEnvApiBase
    ? normalizeApiBase(rawEnvApiBase)
    : (
      isLocalHost
        ? `http://${window.location.hostname === '::1' ? 'localhost' : window.location.hostname}:5000/api`
        : `${window.location.origin.replace('careassist-frontend', 'careassist-backend').replace('-frontend', '-backend')}/api`
    );

  useEffect(() => {
    // Intercept invalid/expired token responses targeting our API and clear stale sessions
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await originalFetch(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(apiBase) && !url.includes('/auth/login') && !url.includes('/auth/register')) {
        if (res.status === 401) {
          setToken(null);
          setUser(null);
          localStorage.removeItem('careassist_token');
          localStorage.removeItem('careassist_user');
        } else if (res.status === 403) {
          try {
            const body = await res.clone().json();
            if (typeof body?.error === 'string' && body.error.toLowerCase().includes('token')) {
              setToken(null);
              setUser(null);
              localStorage.removeItem('careassist_token');
              localStorage.removeItem('careassist_user');
            }
          } catch { /* ignore non-JSON 403 */ }
        }
      }
      return res;
    };
    return () => {
      window.fetch = originalFetch;
    };
  }, [apiBase]);

  useEffect(() => {
    // Load from storage safely and validate stored session against current backend
    const storedToken = localStorage.getItem('careassist_token');
    const storedUser = localStorage.getItem('careassist_user');

    if (!storedToken || !storedUser) {
      setIsLoading(false);
      return;
    }

    try {
      const parsed = JSON.parse(storedUser);
      setToken(storedToken);
      setUser(parsed);
    } catch {
      localStorage.removeItem('careassist_token');
      localStorage.removeItem('careassist_user');
      setIsLoading(false);
      return;
    }
    setIsLoading(false);

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${apiBase}/auth/me`, {
          headers: { 'Authorization': `Bearer ${storedToken}` }
        });
        if (cancelled) return;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          setToken(null);
          setUser(null);
          localStorage.removeItem('careassist_token');
          localStorage.removeItem('careassist_user');
        } else if (res.ok) {
          const freshUser = await res.json();
          setUser(freshUser);
          localStorage.setItem('careassist_user', JSON.stringify(freshUser));
        }
      } catch {
        // Keep session on temporary network/cold-start failure
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  const login = (newToken: string, newUser: User) => {
    setToken(newToken);
    setUser(newUser);
    localStorage.setItem('careassist_token', newToken);
    localStorage.setItem('careassist_user', JSON.stringify(newUser));
  };

  const logout = () => {
    setToken(null);
    setUser(null);
    localStorage.removeItem('careassist_token');
    localStorage.removeItem('careassist_user');
  };

  const updateUser = (updatedFields: Partial<User>) => {
    if (!user) return;
    const mergedUser = { ...user, ...updatedFields };
    setUser(mergedUser);
    localStorage.setItem('careassist_user', JSON.stringify(mergedUser));
  };

  return (
    <AuthContext.Provider value={{ user, token, login, logout, updateUser, isLoading, apiBase }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
