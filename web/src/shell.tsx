import { useEffect, useState } from 'react';

try { document.documentElement.dataset.theme = localStorage.getItem('ems_theme') || 'system'; } catch { /* Use the system appearance when storage is unavailable. */ }

export function Brand({ name = 'Hatzolah' }: { name?: string }) {
  return <div className="brand"><span className="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32"><path d="M12 4h8v8h8v8h-8v8h-8v-8H4v-8h8z" fill="currentColor" /></svg></span><span>{name}<small>EMS OPERATIONS</small></span></div>;
}

export function ThemeControl() {
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('ems_theme') || 'system'; } catch { return 'system'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('ems_theme', theme); } catch { /* Display preference is optional. */ }
  }, [theme]);
  return <label className="theme-control"><span>Appearance</span><select aria-label="Appearance" value={theme} onChange={(e) => setTheme(e.target.value)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>;
}

const paths: Record<string, string> = {
  board: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  calls: 'M8 3H4v4c0 7 6 13 13 13h4v-4l-5-2-2 2-6-6 2-2z',
  reports: 'M6 3h12v18H6z M9 8h6 M9 12h6 M9 16h4',
  fleet: 'M3 7h12v10H3z M15 10h4l3 4v3h-7 M7 17a2 2 0 1 0 0 .1 M18 17a2 2 0 1 0 0 .1 M7 10v4 M5 12h4',
  training: 'm2 9 10-5 10 5-10 5z M6 11v6l6 3 6-3v-6 M22 9v8',
  stats: 'M4 3v18h17 M8 17v-5 M13 17V7 M18 17V4',
  privacy: 'm12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z M8 12l3 3 5-6',
  admin: 'M4 6h16 M4 12h16 M4 18h16 M8 3v6 M16 9v6 M10 15v6',
};
export function NavIcon({ name }: { name: string }) {
  return <svg className="nav-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
