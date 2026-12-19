
async function hashToken(token) {
  const encoded = new TextEncoder().encode(token);

  const hash = await crypto.subtle.digest(
    "SHA-256",
    encoded
  );

  return Array.from(new Uint8Array(hash))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function authenticateRequest(request, env) {
  if (!env.DB) {
    return {
      authenticated: false,
      response: Response.json(
        {
          success: false,
          error: "Database belum tersedia."
        },
        { status: 503 }
      )
    };
  }

  const authorization = request.headers.get("Authorization");
  const cookieHeader = request.headers.get("Cookie") || "";
  const cookie = cookieHeader.split(";").map(part => part.trim()).find(part => part.startsWith("nt_session="));
  const cookieToken = cookie ? decodeURIComponent(cookie.slice("nt_session=".length)) : "";
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : cookieToken;

  if (!token) {
    return {
      authenticated: false,
      response: Response.json(
        {
          success: false,
          error: "Token autentikasi diperlukan."
        },
        { status: 401 }
      )
    };
  }

  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return {
      authenticated: false,
      response: Response.json(
        {
          success: false,
          error: "Token tidak valid."
        },
        { status: 401 }
      )
    };
  }

  try {
    const tokenHash = await hashToken(token);
    const now = new Date().toISOString();

    const session = await env.DB.prepare(`
      SELECT user_id
      FROM sessions
      WHERE token_hash = ?
      AND expires_at > ?
      LIMIT 1
    `).bind(tokenHash, now).first();

    if (!session) {
      return {
        authenticated: false,
        response: Response.json(
          {
            success: false,
            error: "Sesi tidak valid atau sudah kedaluwarsa."
          },
          { status: 401 }
        )
      };
    }

    return {
      authenticated: true,
      userId: session.user_id
    };

  } catch (error) {
    console.error("Authentication Error:", error);

    return {
      authenticated: false,
      response: Response.json(
        {
          success: false,
          error: "Gagal memverifikasi autentikasi."
        },
        { status: 500 }
      )
    };
  }
}
