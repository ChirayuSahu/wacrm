import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { encrypt } from '@/lib/whatsapp/encryption';
import { createClient as createAdminClient } from '@supabase/supabase-js';

const META_API_VERSION = 'v24.0';
const META_TOKEN_URL = `https://graph.facebook.com/${META_API_VERSION}/oauth/access_token`;

interface ResolveAccountIdResult {
  accountId: string | null;
  error?: string;
}

async function resolveAccountId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string
): Promise<ResolveAccountIdResult> {
  const { data, error } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (error || !data?.account_id) {
    return { accountId: null, error: 'Failed to resolve account' };
  }

  return { accountId: data.account_id as string };
}

let _adminClient: ReturnType<typeof createAdminClient> | null = null;

function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient;
}

interface ExchangeCodeResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
}

interface MetaErrorResponse {
  error?: {
    message?: string;
    type?: string;
    code?: number;
  };
}

/**
 * POST /api/whatsapp/connect
 *
 * Receives an authorization code from the Facebook Embedded Signup flow,
 * exchanges it with Meta's Graph API for a Business Integration Token,
 * and stores the WhatsApp credentials in the database.
 *
 * Request body:
 *   { code: string }
 *
 * Response:
 *   { success: true, phone_info: {...} }
 *   { error: '...' }
 */
export async function POST(request: Request) {
  try {
    const supabase = await createClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { accountId, error: accountError } = await resolveAccountId(supabase, user.id);
    if (accountError || !accountId) {
      return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 });
    }

    const body = await request.json();
    const { code } = body;

    if (!code || typeof code !== 'string') {
      return NextResponse.json({ error: 'Authorization code is required' }, { status: 400 });
    }

    const appId = process.env.NEXT_PUBLIC_FACEBOOK_APP_ID;
    const appSecret = process.env.META_APP_SECRET;

    if (!appId || !appSecret) {
      console.error('Missing Facebook app credentials');
      return NextResponse.json({ error: 'Facebook app credentials not configured' }, { status: 500 });
    }

    const tokenUrl = new URL(META_TOKEN_URL);
    tokenUrl.searchParams.set('grant_type', 'fb_exchange_token');
    tokenUrl.searchParams.set('client_id', appId);
    tokenUrl.searchParams.set('client_secret', appSecret);
    tokenUrl.searchParams.set('fb_exchange_token', code);

    const tokenResponse = await fetch(tokenUrl.toString(), { method: 'GET' });

    if (!tokenResponse.ok) {
      let errorMessage = `Meta token exchange failed: ${tokenResponse.status}`;
      try {
        const errorData = (await tokenResponse.json()) as MetaErrorResponse;
        if (errorData.error?.message) {
          errorMessage = errorData.error.message;
        }
      } catch {
        // Use default error message
      }
      console.error('[whatsapp/connect] Token exchange error:', errorMessage);
      return NextResponse.json({ error: errorMessage }, { status: 400 });
    }

    const tokenData = (await tokenResponse.json()) as ExchangeCodeResponse;

    if (!tokenData.access_token) {
      return NextResponse.json({ error: 'No access token in Meta response' }, { status: 400 });
    }

    const accessToken = tokenData.access_token;

    const debugUrl = `https://graph.facebook.com/${META_API_VERSION}/debug_token?input_token=${accessToken}&access_token=${accessToken}`;
    const debugResponse = await fetch(debugUrl);
    const debugData = await debugResponse.json() as { data?: { result?: { token_info?: { business_id?: string; waba_id?: string; phone_number_id?: string } } } };

    const businessId = debugData?.data?.result?.token_info?.business_id || null;
    let wabaId = debugData?.data?.result?.token_info?.waba_id || null;
    let phoneNumberId = debugData?.data?.result?.token_info?.phone_number_id || null;

    if (!businessId || !wabaId || !phoneNumberId) {
      console.warn('[whatsapp/connect] Missing fields from debug_token:', {
        businessId,
        wabaId,
        phoneNumberId,
      });
    }

    if (!businessId || !wabaId || !phoneNumberId) {
      const userInfoUrl = `https://graph.facebook.com/${META_API_VERSION}/me?access_token=${accessToken}`;
      const userInfoResponse = await fetch(userInfoUrl);
      if (userInfoResponse.ok) {
        const userInfo = await userInfoResponse.json() as { id?: string; name?: string };
        console.log('[whatsapp/connect] User info from /me:', userInfo);
      }
    }

    if (!businessId) {
      return NextResponse.json({ error: 'Could not determine Business ID from token. Please ensure your app has the whatsapp_business_management permission.' }, { status: 400 });
    }

    if (!wabaId || !phoneNumberId) {
      const wabaListUrl = `https://graph.facebook.com/${META_API_VERSION}/${businessId}/client_pages?access_token=${accessToken}`;
      const wabaResponse = await fetch(wabaListUrl);
      if (wabaResponse.ok) {
        const wabaData = await wabaResponse.json() as { data?: Array<{ id: string; name: string; type: string }> };
        const wabaEntry = wabaData?.data?.find((p) => p.type === 'whatsapp_business_account');
        if (wabaEntry) {
          if (!wabaId) wabaId = wabaEntry.id;
        }
      }
    }

    if (!phoneNumberId && wabaId) {
      const phoneUrl = `https://graph.facebook.com/${META_API_VERSION}/${wabaId}/phone_numbers?access_token=${accessToken}`;
      const phoneResponse = await fetch(phoneUrl);
      if (phoneResponse.ok) {
        const phoneData = await phoneResponse.json() as { data?: Array<{ id: string; display_phone_number: string; verified: boolean }> };
        const verifiedPhone = phoneData?.data?.find((p) => p.verified);
        if (verifiedPhone) {
          phoneNumberId = verifiedPhone.id;
        } else if (phoneData?.data?.length) {
          phoneNumberId = phoneData.data[0].id;
        }
      }
    }

    if (!wabaId || !phoneNumberId) {
      return NextResponse.json({
        error: 'Could not determine WABA ID or Phone Number ID from token. Please ensure your app has access to the WhatsApp Business account.'
      }, { status: 400 });
    }

    const { data: claimed, error: claimedError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', phoneNumberId)
      .neq('account_id', accountId)
      .maybeSingle();

    if (claimedError) {
      console.error('Error checking phone_number_id ownership:', claimedError);
      return NextResponse.json({ error: 'Failed to validate configuration' }, { status: 500 });
    }

    if (claimed) {
      return NextResponse.json({
        error: 'This WhatsApp phone number is already linked to another account on this instance. Each phone number can only be connected to one wacrm user.',
      }, { status: 409 });
    }

    const encryptedAccessToken = encrypt(accessToken);

    const now = new Date().toISOString();

    const { data: existing } = await supabase
      .from('whatsapp_config')
      .select('id')
      .eq('account_id', accountId)
      .maybeSingle();

    if (existing) {
      const { error: updateError } = await supabase
        .from('whatsapp_config')
        .update({
          phone_number_id: phoneNumberId,
          waba_id: wabaId,
          business_id: businessId,
          access_token: encryptedAccessToken,
          status: 'connected',
          connected_at: now,
          registered_at: now,
          subscribed_apps_at: now,
          updated_at: now,
        })
        .eq('account_id', accountId);

      if (updateError) {
        console.error('Error updating whatsapp_config:', updateError);
        return NextResponse.json({ error: 'Failed to update configuration' }, { status: 500 });
      }
    } else {
      const { error: insertError } = await supabase
        .from('whatsapp_config')
        .insert({
          account_id: accountId,
          user_id: user.id,
          phone_number_id: phoneNumberId,
          waba_id: wabaId,
          business_id: businessId,
          access_token: encryptedAccessToken,
          status: 'connected',
          connected_at: now,
          registered_at: now,
          subscribed_apps_at: now,
        });

      if (insertError) {
        console.error('Error inserting whatsapp_config:', insertError);
        return NextResponse.json({ error: 'Failed to save configuration' }, { status: 500 });
      }
    }

    const verifyUrl = `https://graph.facebook.com/${META_API_VERSION}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating&access_token=${accessToken}`;
    const verifyResponse = await fetch(verifyUrl);
    let phoneInfo = { id: phoneNumberId, display_phone_number: '', verified_name: '' };
    if (verifyResponse.ok) {
      phoneInfo = await verifyResponse.json();
    }

    return NextResponse.json({
      success: true,
      saved: true,
      registered: true,
      phone_info: phoneInfo,
    });
  } catch (error) {
    console.error('Error in WhatsApp connect POST:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}