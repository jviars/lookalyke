/**
 * Twilio's magic test numbers (twilio.com/docs/iam/test-credentials). With test credentials Twilio answers these
 * numbers the same way every time, so a test suite written against test credentials gets the same answers here:
 * for texts (messages.ts), and for calls and buying a number (account.ts).
 */

/** The test number that "passes all validation" as a sender: usable as From without being on the account. */
export const MAGIC_SENDER = "+15005550006";

export interface MagicRefusal {
  code: number;
  message: string;
  why: string;
}

const refusal = (code: number, message: string, why: string): MagicRefusal => ({ code, message, why });

/** POST /Messages: From. */
export function magicTextFrom(from: string): MagicRefusal | null {
  if (from === "+15005550001") return refusal(21212, `The 'From' number ${from} is not a valid phone number, shortcode, or alphanumeric sender ID.`, "is Twilio's test number for an invalid sender");
  if (from === "+15005550007") return refusal(21606, `The From phone number ${from} is not a valid, SMS-capable inbound phone number or short code for your account.`, "is Twilio's test number for a sender that isn't yours");
  if (from === "+15005550008") return refusal(21611, "This 'From' number has exceeded the maximum number of queued messages", "is Twilio's test number for a full message queue");
  return null;
}

/** POST /Messages: To. */
export function magicTextTo(to: string, from: string): MagicRefusal | null {
  if (to === "+15005550001") return refusal(21211, `The 'To' number ${to} is not a valid phone number.`, "is Twilio's test number for an invalid number");
  if (to === "+15005550002") return refusal(21612, `The 'To' phone number: ${to}, is not currently reachable using the 'From' phone number: ${from} via SMS.`, "is Twilio's test number for a number it can't route to");
  if (to === "+15005550003") return refusal(21408, `Permission to send an SMS has not been enabled for the region indicated by the 'To' number: ${to}.`, "is Twilio's test number for a region the account can't text");
  if (to === "+15005550004") return refusal(21610, "Attempt to send to unsubscribed recipient", "is Twilio's test number for a blocked recipient");
  if (to === "+15005550009") return refusal(21614, `'To' number ${to} is not a valid mobile number`, "is Twilio's test number for a number that can't receive texts");
  return null;
}

/** POST /Calls: From (+15005550006 is a valid caller; From numbers not on the account are refused as usual). */
export function magicCallFrom(from: string): MagicRefusal | null {
  if (from === "+15005550001") return refusal(21212, `The 'From' number ${from} is not a valid phone number, shortcode, or alphanumeric sender ID.`, "is Twilio's test number for an invalid caller");
  return null;
}

/** POST /Calls: To. */
export function magicCallTo(to: string): MagicRefusal | null {
  if (to === "+15005550001") return refusal(21217, `Phone number ${to} does not appear to be valid`, "is Twilio's test number for an invalid number");
  if (to === "+15005550002") return refusal(21214, `'To' phone number ${to} cannot be reached`, "is Twilio's test number for a number it can't reach");
  if (to === "+15005550003") return refusal(21215, `Account not authorized to call ${to}. Perhaps you need to enable some international permissions.`, "is Twilio's test number for a region the account can't call");
  if (to === "+15005550004") return refusal(21216, `Call blocked by Twilio: ${to}`, "is Twilio's test number for a blocked number");
  return null;
}

/** POST /IncomingPhoneNumbers: PhoneNumber and AreaCode. "ok" buys it (and, like test credentials, keeps nothing). */
export function magicPurchase(phoneNumber: string | null, areaCode: string | null): MagicRefusal | "ok" | null {
  if (phoneNumber === "+15005550000") return refusal(21422, `PhoneNumber ${phoneNumber} is not available.`, "is Twilio's test number for one that isn't available");
  if (phoneNumber === "+15005550001") return refusal(21421, `PhoneNumber ${phoneNumber} is invalid.`, "is Twilio's test number for an invalid number");
  if (phoneNumber === MAGIC_SENDER) return "ok";
  if (!phoneNumber && areaCode === "533") return refusal(21452, "No phone numbers found in area code 533", "is Twilio's test area code with no numbers left");
  return null;
}
