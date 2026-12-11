/** Fluent for system icons, Fluent Emoji SVGs for page emoji. */
import type { CSSProperties } from "react";
import ICONS from "@/components/ui/icon/fluent";
import { EMOJI_SVGS } from "@/client/emoji-loader";
import type { FileType } from "@/lib/types";
import { Fragment, useState } from "react";
import { emojiSvgUrl } from "@/lib/emoji-key";

// Fluent icon names keyed by file/type; the fallback is QuestionCircle24Color.
const FLUENT_TYPE_ICONS: Record<string, string> = {
  archive: "DocumentFolder24Color",
  code: "Code24Color",
  doc: "TextBulletListSquare24Color",
  email: "Mail24Color",
  image: "Image24Color",
  kumidraw: "DesignIdeas24Color",
  mermaid: "Molecule24Color",
  pageinfo: "DocumentText24Color",
  sheet: "Table24Color",
  slide: "SlideTextSparkle24Color",
  toc: "AppsListDetail24Color",
};

const FILE_TYPE_FALLBACK = "QuestionCircle24Color";

// Cache computed data URIs so btoa() only runs once per emoji.
// Capped at 500 entries to prevent unbounded memory growth.
const DATA_URI_CACHE_MAX = 500;
const dataUriCache = new Map<string, string>();

function getDataUri(emoji: string): string {
  let uri = dataUriCache.get(emoji);
  if (uri === undefined) {
    const svgText = EMOJI_SVGS[emoji];
    if (svgText !== undefined && svgText !== "") {
      uri = `data:image/svg+xml;base64,${btoa(svgText)}`;
      // Evict oldest entry when at capacity
      if (dataUriCache.size >= DATA_URI_CACHE_MAX) {
        const firstKey = dataUriCache.keys().next().value;
        if (firstKey !== undefined) {
          dataUriCache.delete(firstKey);
        }
      }
      dataUriCache.set(emoji, uri);
    }
  }
  return uri ?? "";
}

interface EmojiImageProps {
  emoji: string;
  size: number | string;
  wrapStyle: CSSProperties;
  className?: string;
}

/**
 * One emoji as a Fluent SVG. Uses the in-memory set when the picker has loaded
 * it, otherwise fetches just this emoji from /api/emoji/:key (cached by the
 * browser). Emoji the set does not cover (some skin tones, flags) fall back
 * to the native character.
 */
function EmojiImage({ emoji, size, wrapStyle, className }: EmojiImageProps): JSX.Element {
  const [missing, setMissing] = useState(false);

  if (missing) {
    return (
      <span
        style={{
          ...wrapStyle,
          fontSize: typeof size === "number" ? size * 0.8 : size,
          lineHeight: 1,
        }}
        className={className}
      >
        {emoji}
      </span>
    );
  }

  const dataUri = getDataUri(emoji);
  return (
    <span style={wrapStyle} className={className}>
      <img
        src={dataUri === "" ? emojiSvgUrl(emoji) : dataUri}
        alt={emoji}
        onError={() => {
          setMissing(true);
        }}
        style={{
          display: "block",
          height: "100%",
          margin: 0,
          width: "100%",
        }}
      />
    </span>
  );
}

interface EmojiIconProps {
  /** Emoji character to render (may be overridden to a Color icon). */
  emoji?: string;
  /** File type string rendered when no emoji is set. */
  fileType?: FileType;
  /** Pixel size or CSS length (e.g. "1.2em") for both the icon and the emoji. Default: 16. */
  size?: number | string;
  className?: string;
  style?: CSSProperties;
}

function EmojiIcon({ emoji, fileType, size = 16, className, style }: EmojiIconProps): JSX.Element {
  const wrapStyle: CSSProperties = {
    ...style,
    alignItems: "center",
    display: "inline-flex",
    height: size,
    justifyContent: "center",
    width: size,
  };

  // Emoji path. key={emoji} resets the "missing" state when the emoji changes.
  if (emoji !== undefined && emoji !== "") {
    return (
      <EmojiImage
        key={emoji}
        emoji={emoji}
        size={size}
        wrapStyle={wrapStyle}
        className={className}
      />
    );
  }

  // File-type path: resolve icon from central map, fall back to QuestionCircle24Color.
  if (fileType) {
    const iconName = FLUENT_TYPE_ICONS[fileType] ?? FILE_TYPE_FALLBACK;
    let svg = ICONS[iconName];
    const isMuted = fileType === "code" || fileType === "image";
    if (svg !== undefined) {
      // Inject width/height so the SVG fills the wrapper span.
      svg = svg.replace("<svg", `<svg style="width: ${size}px; height: ${size}px"`);
    }
    return (
      <span
        style={wrapStyle}
        className={isMuted ? "text-muted-foreground" : className}
        {...(svg === undefined ? {} : { dangerouslySetInnerHTML: { __html: svg } })}
      />
    );
  }

  return <span style={wrapStyle} className={className} />;
}

// Same emoji regex as rehypeEmojiPlugin; kept here to avoid ui -> editor imports.
const TITLE_EMOJI_RE =
  /(?:[*#0-9]\uFE0F?\u20E3|[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]?(?:\u200D(?:\p{Extended_Pictographic}|\u2640\uFE0F?|\u2642\uFE0F?)[\p{Emoji_Modifier}\uFE0F]?)*)/gu;

/**
 * Renders a plain string with any embedded emoji swapped for <EmojiIcon>.
 * Sizing is relative ("1em") so it matches the surrounding text naturally.
 */
function TitleWithEmoji({ title }: { title: string }): JSX.Element {
  const re = new RegExp(TITLE_EMOJI_RE.source, TITLE_EMOJI_RE.flags);
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(title)) !== null) {
    if (match.index > lastIndex) {
      parts.push(<Fragment key={lastIndex}>{title.slice(lastIndex, match.index)}</Fragment>);
    }
    parts.push(
      <EmojiIcon
        key={match.index}
        emoji={match[0]}
        size="1.07lh"
        className="inline align-middle"
      />,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < title.length) {
    parts.push(<Fragment key={lastIndex}>{title.slice(lastIndex)}</Fragment>);
  }
  if (parts.length === 0) {
    return <>{title}</>;
  }
  return <>{parts}</>;
}

export { EmojiIcon, TitleWithEmoji };
