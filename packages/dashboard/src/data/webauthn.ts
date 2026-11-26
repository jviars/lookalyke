/**
 * Passkeys, without a library. The server speaks SimpleWebAuthn's JSON shapes (binary values as base64url); the
 * browser wants ArrayBuffers. These two functions are the only place the two meet.
 */

const toBuffer = (b64url: string): ArrayBuffer => {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

const toBase64url = (buf: ArrayBuffer | null | undefined): string | undefined => {
  if (!buf) return undefined;
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

interface DescriptorJSON {
  id: string;
  type?: string;
  transports?: string[];
}

export interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: DescriptorJSON[];
  userVerification?: UserVerificationRequirement;
  extensions?: Record<string, unknown>;
}

export interface CreationOptionsJSON {
  challenge: string;
  rp: PublicKeyCredentialRpEntity;
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: DescriptorJSON[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
  extensions?: Record<string, unknown>;
}

const descriptor = (d: DescriptorJSON): PublicKeyCredentialDescriptor => ({
  id: toBuffer(d.id),
  type: "public-key",
  transports: d.transports as AuthenticatorTransport[] | undefined,
});

export const passkeysSupported = () => typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials;

/** Why a passkey step failed, in a sentence a person can use. */
export function passkeyErrorMessage(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError") return "The passkey prompt was closed or timed out.";
  if (name === "InvalidStateError") return "This device already has a passkey for this account.";
  if (name === "SecurityError") return "Passkeys need a secure address: localhost, or https.";
  if (name === "NotSupportedError") return "This browser can\u2019t make a passkey here.";
  return (e as Error)?.message || "The passkey didn\u2019t work.";
}

/** Ask the browser to sign in with a passkey; returns the JSON the server's `verify` route expects. */
export async function getPasskey(options: RequestOptionsJSON): Promise<unknown> {
  if (!passkeysSupported()) throw new Error("This browser doesn\u2019t support passkeys.");
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: toBuffer(options.challenge),
      timeout: options.timeout,
      rpId: options.rpId,
      allowCredentials: options.allowCredentials?.map(descriptor),
      userVerification: options.userVerification,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No passkey was chosen.");
  const r = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: toBase64url(cred.rawId),
    type: cred.type,
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      authenticatorData: toBase64url(r.authenticatorData),
      clientDataJSON: toBase64url(r.clientDataJSON),
      signature: toBase64url(r.signature),
      userHandle: toBase64url(r.userHandle),
    },
  };
}

/** Ask the browser to make a passkey; returns the JSON the server's `verify` route expects. */
export async function createPasskey(options: CreationOptionsJSON): Promise<unknown> {
  if (!passkeysSupported()) throw new Error("This browser doesn\u2019t support passkeys.");
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: toBuffer(options.challenge),
      rp: options.rp,
      user: { id: toBuffer(options.user.id), name: options.user.name, displayName: options.user.displayName },
      pubKeyCredParams: options.pubKeyCredParams,
      timeout: options.timeout,
      excludeCredentials: options.excludeCredentials?.map(descriptor),
      authenticatorSelection: options.authenticatorSelection,
      attestation: options.attestation,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("No passkey was made.");
  const r = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: toBase64url(cred.rawId),
    type: cred.type,
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      attestationObject: toBase64url(r.attestationObject),
      clientDataJSON: toBase64url(r.clientDataJSON),
      transports: typeof r.getTransports === "function" ? r.getTransports() : undefined,
    },
  };
}
