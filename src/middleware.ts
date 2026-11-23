import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { supabaseEnv } from "@/lib/supabase/env";

export async function middleware(request: NextRequest) {
  const env = supabaseEnv();
  // Without Supabase configured, let pages render a setup notice.
  if (!env) return NextResponse.next({ request });

  let response = NextResponse.next({ request });
  const supabase = createServerClient(env.url, env.key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });

  // Verify the session locally from the JWT (no round trip to the auth server on
  // every request); refreshes the token and cookies when it has expired.
  const { data } = await supabase.auth.getClaims();
  const user = data?.claims ?? null;

  // The slip link sent to brokers opens without signing in (it only shows one slip, by its long random token).
  if (request.nextUrl.pathname.startsWith("/slip/")) return response;
  // The weighbridge machine and the sync scheduler have no browser session: these routes check
  // their own key (a machine API key, or WEIGHBRIDGE_SYNC_SECRET) before doing anything.
  if (request.nextUrl.pathname.startsWith("/api/weighbridge/")) return response;
  const isLogin = request.nextUrl.pathname.startsWith("/login");
  // API callers get a JSON 401 instead of a redirect to the sign-in page.
  if (!user && request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  }
  if (!user && !isLogin) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  if (user && isLogin) {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
