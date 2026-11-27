/**
 * The few Frontend API paths the plugin leaves out, which the sandbox's PUBLIC key may call from a browser:
 * `GET /v1/environment` and `GET /v1/client`, answering an instance with nobody signed in. The public key stands in
 * for a publishable key on these two paths only: it is not one in Clerk's format (`pk_test_` + the base64 of
 * "<Frontend API host>$", which is how ClerkJS and `@clerk/backend` find the Frontend API), so ClerkJS itself cannot be
 * started against this fake, and its sign-in flows are not part of it (use OAuth, or the Backend API).
 */
import { deriveHex, randomHex } from "../../ids.js";
import { currentLk, type EmulatorParts } from "../kit.js";

export const frontendAllows = (method: string, path: string) => (method === "GET" && path === "/v1/environment") || path === "/v1/client" || path.startsWith("/v1/client/");

const attr = (on: boolean, extra: Record<string, unknown> = {}) => ({ enabled: on, required: false, used_for_first_factor: on, first_factors: on ? ["email_code"] : [], used_for_second_factor: false, second_factors: [], verifications: on ? ["email_code"] : [], verify_at_sign_up: on, ...extra });

export function extendFrontend({ app }: EmulatorParts) {
  app.get("/v1/environment", (c: any) => {
    const lk = currentLk()!;
    const now = lk.now();
    const id = (p: string) => `${p}_${deriveHex(lk.sandbox.publicKey, 27)}`;
    return c.json({
      auth_config: { object: "auth_config", id: id("aac"), first_factors: ["email_code"], second_factors: [], email_address_verification_strategies: ["email_code"], single_session_mode: true, enhanced_email_deliverability: false, test_mode: true, cookieless_dev: false, url_based_session_syncing: false, claimed_at: null, reverification: false },
      display_config: {
        object: "display_config",
        id: id("display_config"),
        instance_environment_type: "development",
        application_name: lk.sandbox.name,
        theme: { buttons: { font_color: "#ffffff", font_family: "sans-serif", font_weight: "600" }, general: { color: "#6c47ff", padding: "1em", box_shadow: "0 2px 8px rgba(0, 0, 0, 0.2)", font_color: "#151515", font_family: "sans-serif", border_radius: "0.375em", background_color: "#ffffff", label_font_weight: "500" }, accounts: { background_color: "#ffffff" } },
        preferred_sign_in_strategy: "password",
        logo_image_url: "",
        favicon_image_url: "",
        home_url: lk.appUrl,
        sign_in_url: "",
        sign_up_url: "",
        user_profile_url: "",
        after_sign_in_url: "/",
        after_sign_up_url: "/",
        branded: false,
        captcha_public_key: null,
        support_email: null,
        show_devmode_warning: false,
        organization_profile_url: "",
        create_organization_url: "",
      },
      user_settings: {
        attributes: { email_address: attr(true, { required: true }), phone_number: attr(false), username: attr(false), web3_wallet: attr(false), first_name: attr(false), last_name: attr(false), password: attr(true, { required: true, used_for_first_factor: false, first_factors: [], verifications: [], verify_at_sign_up: false }), authenticator_app: attr(false), ticket: attr(false), backup_code: attr(false), passkey: attr(false) },
        sign_in: { second_factor: { required: false } },
        sign_up: { captcha_enabled: false, captcha_widget_type: "smart", custom_action_required: false, progressive: true, mode: "public", legal_consent_enabled: false },
        restrictions: { allowlist: { enabled: false }, blocklist: { enabled: false }, block_email_subaddresses: { enabled: false }, block_disposable_email_domains: { enabled: false }, ignore_dots_for_gmail_addresses: { enabled: false } },
        username_settings: { min_length: 4, max_length: 64 },
        actions: { delete_self: true, create_organization: true },
        social: {},
        password_settings: { disable_hibp: false, min_length: 8, max_length: 0, require_special_char: false, require_numbers: false, require_uppercase: false, require_lowercase: false, show_zxcvbn: false, min_zxcvbn_strength: 0, enforce_hibp_on_sign_in: false, allowed_special_characters: "" },
        passkey_settings: { allow_autofill: true, show_sign_in_button: true },
        saml: { enabled: false },
        enterprise_sso: { enabled: false },
      },
      organization_settings: { object: "organization_settings", id: id("organization_settings"), enabled: true, max_allowed_memberships: 5, actions: { admin_delete: true }, domains: { enabled: false, enrollment_modes: [], default_role: "org:member" }, creator_role: "org:admin", force_organization_selection: false },
      maintenance_mode: false,
      fraud_settings: { object: "fraud_settings", native: { device_attestation_mode: "disabled" } },
      id: id("env"),
      object: "environment",
      updated_at: now,
    });
  });

  app.get("/v1/client", (c: any) => {
    const lk = currentLk()!;
    const now = lk.now();
    return c.json({
      response: { object: "client", id: `client_${randomHex(27)}`, sessions: [], sign_in: null, sign_up: null, last_active_session_id: null, last_authentication_strategy: null, cookie_expires_at: null, captcha_bypass: false, created_at: now, updated_at: now },
      client: null,
    });
  });
}
