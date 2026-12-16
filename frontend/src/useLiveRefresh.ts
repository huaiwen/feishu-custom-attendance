import { useEffect, useRef } from 'react';

// Only refresh visible pages. Read the latest filters without restarting the timer.
export function useLiveRefresh(run: () => void, interval = 30000, watchSpot = false) {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    let last = Date.now();
    const tick = () => {
      if (document.hidden || Date.now() - last < 750) return;
      last = Date.now();
      latest.current();
    };
    const hash = () => {
      if (watchSpot && location.hash.startsWith('#spotcheck=')) latest.current();
    };
    const timer = window.setInterval(tick, interval);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('pageshow', tick);
    window.addEventListener('focus', tick);
    window.addEventListener('hashchange', hash);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('pageshow', tick);
      window.removeEventListener('focus', tick);
      window.removeEventListener('hashchange', hash);
    };
  }, [interval, watchSpot]);
}
