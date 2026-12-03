import { AvatarImage } from "@/components/ui/avatar";
import { safeCardImageSrc } from "@/lib/card-image";

/**
 * The contact's captured card image inside an <Avatar>, or nothing when the
 * stored value is not one the portal may render (see lib/card-image.ts); the
 * avatar's fallback (initials) shows instead.
 */
export function ContactCardImage({ cardImageUrl, className }: { cardImageUrl?: string | null; className?: string }) {
  const src = safeCardImageSrc(cardImageUrl);
  if (!src) return null;
  return <AvatarImage src={src} alt="" className={className} />;
}
