/**
 * AWS Signature Version 4, for the one call this project makes to SES.
 *
 * Written out rather than pulled in: the AWS SDK is a large dependency for a single POST, and this
 * codebase already verifies SNS signatures by hand for the same reason. The algorithm is fully
 * specified and does not drift —
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv4-signing-process.html
 *
 * Only what SESv2's `SendEmail` needs is implemented: a single POST with a JSON body, no chunked
 * uploads, no pre-signed URLs, no query-string signing. Anything else should use the SDK.
 */
import { createHash, createHmac } from "node:crypto";

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Present for temporary credentials (STS, instance roles); signed as `x-amz-security-token`. */
  sessionToken: string | null;
}

export interface SigV4Request {
  method: string;
  /** Host only, e.g. `email.eu-west-1.amazonaws.com`. */
  host: string;
  /** Absolute path, already URI-encoded, e.g. `/v2/email/outbound-emails`. */
  path: string;
  region: string;
  service: string;
  body: string;
  /** Extra headers to sign alongside the mandatory ones. Lower-cased keys. */
  headers?: Record<string, string>;
  /** Injectable so a test can assert the exact signature rather than re-deriving it. */
  now?: Date;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (key: Buffer | string, value: string): Buffer => createHmac("sha256", key).update(value, "utf8").digest();

/** `20260223T174530Z` and its `20260223` date part. */
export function amzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * Header values are trimmed and inner whitespace collapsed before signing. Skipping this is the
 * usual cause of a signature that verifies locally and is rejected by AWS.
 */
function canonicalValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** The complete set of headers to send, `Authorization` included. */
export function signRequest(request: SigV4Request, credentials: SigV4Credentials): Record<string, string> {
  const { amzDate: stamp, dateStamp } = amzDate(request.now ?? new Date());
  const payloadHash = sha256Hex(request.body);

  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(request.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])),
    host: request.host,
    "x-amz-date": stamp,
    "x-amz-content-sha256": payloadHash,
  };
  if (credentials.sessionToken !== null) headers["x-amz-security-token"] = credentials.sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${canonicalValue(headers[name])}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    request.method.toUpperCase(),
    request.path,
    "", // no query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${request.region}/${request.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", stamp, scope, sha256Hex(canonicalRequest)].join("\n");

  const signingKey = ["aws4_request"].reduce(
    (key, part) => hmac(key, part),
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, dateStamp), request.region), request.service),
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  return {
    ...headers,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
