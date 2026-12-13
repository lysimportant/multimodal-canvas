import { useEffect, useRef, useState } from 'react';

/** Defer the first lease only. Panning away must not tear down the viewer or restart a fetch. */
export function useThumbnailVisibility(identity: string | undefined) {
  const placeholder = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState<string>();
  const pending = Boolean(
    identity && identity !== seen && typeof IntersectionObserver !== 'undefined',
  );
  useEffect(() => {
    if (!pending || !placeholder.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          setSeen(identity);
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(placeholder.current);
    return () => observer.disconnect();
  }, [identity, pending]);
  return { pending, placeholder };
}
