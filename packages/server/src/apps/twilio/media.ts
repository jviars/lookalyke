/**
 * Photos on a text. A customer's photo (or one your app attaches) has no real bytes in a sandbox, so the address
 * that is given out serves a small placeholder picture of the right kind. Shared by Twilio and Quo.
 */

const JPEG_B64 = "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAEKADAAQAAAABAAAAEAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAEAAQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMACQkJCQkJEAkJEBYQEBAWHhYWFhYeJh4eHh4eJi4mJiYmJiYuLi4uLi4uLjc3Nzc3N0BAQEBASEhISEhISEhISP/bAEMBCwwMEhESHxERH0szKjNLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS//dAAQAAf/aAAwDAQACEQMRAD8AZEK0YhVKIVoRCuqpROfBs//Z";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAABzklEQVR4nAXBoQ5FAAAAQB8miqIoiqIomQl2E95MMBPMBDPBTBB827sLQlWkilWJKlVlqlxVqEpVraLqVZNqVR2qWxWEmkgTaxJNqsk0uabQlJpaQ9NrJs2qOTS3Jgi1kTbWJtpUm2lzbaEttbWWttdO2lV7aG9tEOoiXaxLdKku0+W6Qlfqah1dr5t0q+7Q3bog9Iv8Yr/EL/XL/HK/wq/0q/349X6T3+p3+N1+QWiIDLEhMaSGzJAbCkNpqA0MvWEyrIbDcBuC0BgZY2NiTI2ZMTcWxtJYGxl742RcjYfxNgahOTLH5sScmjNzbi7Mpbk2M/fmybyaD/NtDkJLZIktiSW1ZJbcUlhKS21h6S2TZbUcltsShLbIFtsSW2rLbLmtsJW22sbW2ybbajtsty0I7ZE9tif21J7Zc3thL+21nb23T/bVfthvexA6I2fsTJypM3PmzsJZOmsnZ++cnKvzcN7OIHRFrtiVuFJX5spdhat01S6u3jW5Vtfhul1B6Ik8sSfxpJ7Mk3sKT+mpPTy9Z/KsnsNze4LQG3ljb+JNvZk39xbe0lt7eXvv5F29h/f2BqEv8sW+xJf6Ml/uK3ylr/bx9b7Jt/oO3+37A9ygpBAFwqNJAAAAAElFTkSuQmCC";

export const placeholderJpeg = () => Buffer.from(JPEG_B64, "base64");
export const placeholderPng = () => Buffer.from(PNG_B64, "base64");

/** The type of file a name or address ends in. Unknown endings are treated as photos. */
export function contentTypeOf(nameOrUrl: string): string {
  const path = nameOrUrl.split(/[?#]/)[0] ?? "";
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "pdf":
      return "application/pdf";
    case "mp4":
      return "video/mp4";
    case "heic":
      return "image/heic";
    case "vcf":
      return "text/vcard";
    default:
      return "image/jpeg";
  }
}

/** The bytes to serve for a photo's address: a PNG for png names, a JPEG for everything else. */
export function placeholderFor(nameOrUrl: string): { body: Buffer; type: string } {
  return contentTypeOf(nameOrUrl) === "image/png" ? { body: placeholderPng(), type: "image/png" } : { body: placeholderJpeg(), type: "image/jpeg" };
}

/** The last part of an address or path: "https://x.test/a/gate.jpg?s=1" -> "gate.jpg". */
export function fileNameOf(urlOrPath: string, fallback = "photo.jpg"): string {
  const path = (urlOrPath.split(/[?#]/)[0] ?? "").replace(/\/+$/, "");
  const last = path.slice(path.lastIndexOf("/") + 1);
  return last ? decodeURIComponent(last) : fallback;
}
