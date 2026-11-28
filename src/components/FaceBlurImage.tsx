import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { getBlurredUrl } from '../lib/faceBlur';

type Props = ImgHTMLAttributes<HTMLImageElement> & { src: string };

/**
 * Remplace <img> pour les photos de pancartes : les visages sont repérés et
 * pixelisés automatiquement. Tant que l'analyse n'est pas finie, la photo
 * entière reste floue, pour qu'aucun visage ne soit visible même un instant.
 */
export function FaceBlurImage({ src, style, ...rest }: Props) {
  const [ready, setReady] = useState<{ from: string; url: string } | null>(null);

  useEffect(() => {
    let alive = true;
    getBlurredUrl(src)
      .then((url) => alive && setReady({ from: src, url }))
      .catch((err) => {
        // Si la détection échoue (réseau, vieux navigateur), on garde la
        // photo entièrement floue plutôt que de montrer les visages.
        console.warn('Floutage des visages impossible :', err);
      });
    return () => {
      alive = false;
    };
  }, [src]);

  const done = ready?.from === src;
  return (
    <img
      {...rest}
      src={done ? ready.url : src}
      crossOrigin="anonymous"
      style={{
        ...style,
        filter: done ? style?.filter : 'blur(14px)',
        transition: 'filter 0.2s ease',
      }}
    />
  );
}
