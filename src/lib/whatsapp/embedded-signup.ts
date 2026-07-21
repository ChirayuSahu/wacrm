/**
 * Meta Embedded Signup helpers.
 *
 * These functions wrap the Facebook JS SDK's FB.login() flow for
 * embedded WhatsApp Business account connection. They handle:
 *   - Loading the Facebook SDK asynchronously
 *   - Initializing with the app config
 *   - Launching the embedded signup popup
 *   - Exchanging the authorization code for an access token
 */

declare global {
  interface Window {
    fbAsyncInit: () => void;
    FB: {
      init: (options: FBInitOptions) => void;
      login: (callback: (response: FBLoginResponse) => void, options: FBLoginOptions) => void;
      getLoginStatus: (callback: (response: FBLoginResponse) => void, roundtrip?: boolean) => void;
    };
  }
}

interface FBInitOptions {
  appId: string;
  cookie: boolean;
  xfbml: boolean;
  version: string;
}

interface FBLoginOptions {
  config_id: string;
  response_type: string;
  override_default_response_type: boolean;
  extras?: {
    feature: string;
    sessionInfoVersion: string;
  };
}

interface FBLoginResponse {
  status?: string;
  authResponse?: {
    accessToken: string;
    code: string;
    expiresIn: number;
    grantedScopes?: string;
    reauthorize_required?: boolean;
    signedRequest: string;
    userID: string;
  };
}

export interface EmbeddedSignupSessionInfo {
  waba_id: string;
  phone_number_id: string;
  business_id: string;
  code?: string;
}

let sdkLoaded = false;
let sdkLoading = false;
const LOAD_TIMEOUT_MS = 10000;

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existingScript = document.querySelector(`script[src="${src}"]`);
    if (existingScript) {
      resolve();
      return;
    }

    const script = document.createElement('script');
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load Facebook SDK script: ${src}`));
    document.head.appendChild(script);
  });
}

export async function loadFacebookSDK(): Promise<void> {
  if (sdkLoaded) return;
  if (sdkLoading) {
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (sdkLoaded) {
          clearInterval(check);
          resolve(undefined);
        }
      }, 50);
    });
    return;
  }

  sdkLoading = true;
  const src = 'https://connect.facebook.net/en_US/sdk.js';

  await Promise.race([
    loadScript(src),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Facebook SDK load timeout')), LOAD_TIMEOUT_MS)
    ),
  ]);

  sdkLoaded = true;
  sdkLoading = false;
}

export function initFacebookSDK(appId: string): void {
  if (!window.FB) {
    throw new Error('Facebook SDK not loaded. Call loadFacebookSDK() first.');
  }

  window.fbAsyncInit = function () {
    window.FB.init({
      appId,
      cookie: true,
      xfbml: false,
      version: 'v24.0',
    });
  };
}

export interface LaunchEmbeddedSignupOptions {
  configId: string;
  onError?: (error: Error) => void;
}

export function launchEmbeddedSignup(
  options: LaunchEmbeddedSignupOptions
): Promise<string> {
  const { configId, onError } = options;

  if (!window.FB) {
    const err = new Error('Facebook SDK not initialized. Call loadFacebookSDK() and initFacebookSDK() first.');
    onError?.(err);
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    window.FB.login(
      (response) => {
        if (response.authResponse?.code) {
          resolve(response.authResponse.code);
        } else {
          const err = new Error('Embedded signup was cancelled or failed');
          onError?.(err);
          reject(err);
        }
      },
      {
        config_id: configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: {
          feature: 'whatsapp_embedded_signup',
          sessionInfoVersion: '3',
        },
      }
    );
  });
}

export async function exchangeCodeForToken(code: string): Promise<{
  success: boolean;
  saved?: boolean;
  registered?: boolean;
  phone_info?: {
    id: string;
    display_phone_number: string;
    verified_name?: string;
    quality_rating?: string;
  };
  error?: string;
}> {
  const response = await fetch('/api/whatsapp/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || `Failed to exchange code: ${response.status}`);
  }

  return data;
}