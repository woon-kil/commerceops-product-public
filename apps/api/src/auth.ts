import { createHash, randomBytes } from 'node:crypto';
import {
  Controller, ForbiddenException, Get, HttpCode, Injectable, Logger, Post, Req, Res,
  ServiceUnavailableException, UnauthorizedException, UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Database, errorCode } from './database';

const KAKAO_AUTHORIZE_URL = 'https://kauth.kakao.com/oauth/authorize';
const KAKAO_TOKEN_URL = 'https://kauth.kakao.com/oauth/token';
const KAKAO_USER_URL = 'https://kapi.kakao.com/v2/user/me';

export const SESSION_COOKIE = 'co_session';
const LOGIN_COOKIE = 'co_login';
const LOGIN_COOKIE_PATH = '/api/v1/auth/kakao';
const LOGIN_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Express 요청·응답 중 이 모듈이 쓰는 부분만 정의합니다. */
export interface HttpRequest {
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
}
interface HttpResponse {
  setHeader(name: string, value: string | string[]): unknown;
  redirect(status: number, url: string): void;
}

interface SessionUserRow extends RowDataPacket {
  id: number;
  role: 'CUSTOMER' | 'ADMIN';
}

class LoginFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** 핸들러보다 먼저 실행되므로 리다이렉트와 예외 필터가 만든 오류 응답에도 헤더가 남습니다. */
export function noStore(_request: unknown, response: HttpResponse, next: () => void) {
  response.setHeader('Cache-Control', 'no-store');
  next();
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function readCookie(request: HttpRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  for (const part of (typeof header === 'string' ? header : '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      const value = part.slice(separator + 1).trim();
      return TOKEN_PATTERN.test(value) ? value : undefined;
    }
  }
  return undefined;
}

function queryValue(request: HttpRequest, name: string): string | undefined {
  const value = request.query[name];
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 ? value : undefined;
}

export function appOrigin(): string {
  return process.env.APP_ORIGIN ?? 'http://localhost:3000';
}

function cookieHeader(name: string, value: string, path: string, maxAgeSeconds: number): string {
  const secure = appOrigin().startsWith('https://') ? '; Secure' : '';
  return `${name}=${value}; Path=${path}; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure}`;
}

interface KakaoConfig {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
}

/** 키는 런타임 환경변수로만 받습니다. 없으면 로그인만 비활성화하고 상품 기능은 그대로 둡니다. */
function kakaoConfig(): KakaoConfig | null {
  const clientId = process.env.KAKAO_REST_API_KEY;
  if (!clientId) return null;
  const apiOrigin = process.env.API_PUBLIC_ORIGIN ?? 'http://localhost:3001';
  return {
    clientId,
    clientSecret: process.env.KAKAO_CLIENT_SECRET || undefined,
    redirectUri: `${apiOrigin}/api/v1/auth/kakao/callback`,
  };
}

/** 브라우저가 보낸 Origin이 화면 주소와 다르면 거절합니다. Origin이 없는 요청은 웹 서버의 내부 호출이므로 허용합니다. */
export function requireAppOrigin(request: HttpRequest) {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== appOrigin()) throw new ForbiddenException('허용되지 않은 요청입니다.');
}

/**
 * 본문이 있는 쓰기 요청은 JSON만 받습니다. 브라우저가 사전 요청 없이 다른 출처에서 보낼 수 있는
 * 폼·텍스트 본문을 막기 위해서입니다.
 */
export function requireJsonBody(request: HttpRequest) {
  const contentType = request.headers['content-type'];
  const mediaType = typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') throw new UnsupportedMediaTypeException('JSON 본문만 받습니다.');
}

@Injectable()
export class AuthService {
  constructor(private readonly db: Database) {}

  /** 일회성 state와 브라우저 값을 만들고 해시만 저장합니다. */
  async startLogin(config: KakaoConfig) {
    const state = newToken();
    const browserValue = newToken();
    const pool = this.db.pool;
    await pool.execute('DELETE FROM login_states WHERE expires_at <= UTC_TIMESTAMP(3) LIMIT 100');
    await pool.execute(
      `INSERT INTO login_states (state_hash, browser_hash, expires_at)
       VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL ${LOGIN_TTL_SECONDS} SECOND)`,
      [sha256(state), sha256(browserValue)],
    );
    const authorizeUrl = new URL(KAKAO_AUTHORIZE_URL);
    authorizeUrl.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      state,
    }).toString();
    return { browserValue, authorizeUrl: authorizeUrl.toString() };
  }

  /**
   * state는 브라우저 값이 맞고 만료되지 않은 경우에만 한 번 소비됩니다.
   * 소비에 성공한 요청만 인가 코드를 교환하므로 같은 state로 세션이 두 번 발급되지 않습니다.
   */
  async completeLogin(
    config: KakaoConfig, state: string, browserValue: string, code: string, previousSession?: string,
  ): Promise<string> {
    const [consumed] = await this.db.pool.execute<ResultSetHeader>(
      `DELETE FROM login_states
       WHERE state_hash = ? AND browser_hash = ? AND expires_at > UTC_TIMESTAMP(3)`,
      [sha256(state), sha256(browserValue)],
    );
    if (consumed.affectedRows !== 1) throw new LoginFailure('STATE_REJECTED');

    const kakaoUserId = await this.kakaoUserId(config, code);
    const [user] = await this.db.pool.execute<ResultSetHeader>(
      `INSERT INTO users (provider, subject, role, last_login_at)
       VALUES ('kakao', ?, 'CUSTOMER', UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE last_login_at = UTC_TIMESTAMP(3), id = LAST_INSERT_ID(id)`,
      [kakaoUserId],
    );
    if (previousSession) await this.endSession(previousSession);
    const token = newToken();
    await this.db.pool.execute(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES (?, ?, UTC_TIMESTAMP(3) + INTERVAL ${SESSION_TTL_SECONDS} SECOND)`,
      [sha256(token), user.insertId],
    );
    return token;
  }

  async sessionUser(token: string) {
    const [rows] = await this.db.pool.execute<SessionUserRow[]>(
      `SELECT u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP(3)`,
      [sha256(token)],
    );
    return rows[0];
  }

  /** 세션 쿠키로 현재 사용자를 확인합니다. 없거나 만료되면 401, DB 오류는 503입니다. */
  async requireUser(request: HttpRequest, logger: Logger): Promise<SessionUserRow> {
    const token = readCookie(request, SESSION_COOKIE);
    if (!token) throw new UnauthorizedException('로그인이 필요합니다.');
    let user: SessionUserRow | undefined;
    try {
      user = await this.sessionUser(token);
    } catch (error: unknown) {
      logger.error(`Session lookup failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('로그인 상태를 확인할 수 없습니다.');
    }
    if (!user) throw new UnauthorizedException('로그인이 필요합니다.');
    return user;
  }

  async endSession(token: string) {
    await this.db.pool.execute('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
  }

  /** 인가 코드를 토큰으로 바꾸고 카카오 회원번호만 읽습니다. 카카오 토큰은 저장하지 않습니다. */
  private async kakaoUserId(config: KakaoConfig, code: string): Promise<string> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      code,
    });
    if (config.clientSecret) form.set('client_secret', config.clientSecret);

    let tokenResponse: Response;
    let userResponse: Response;
    try {
      tokenResponse = await fetch(KAKAO_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
        body: form,
        signal: AbortSignal.timeout(5000),
      });
      if (!tokenResponse.ok) throw new LoginFailure(`KAKAO_TOKEN_HTTP_${tokenResponse.status}`);
      const { access_token: accessToken } = (await tokenResponse.json()) as { access_token?: unknown };
      if (typeof accessToken !== 'string' || !accessToken) throw new LoginFailure('KAKAO_TOKEN_INVALID');

      userResponse = await fetch(KAKAO_USER_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!userResponse.ok) throw new LoginFailure(`KAKAO_USER_HTTP_${userResponse.status}`);
      const { id } = (await userResponse.json()) as { id?: unknown };
      // 회원번호는 Long입니다. JSON 숫자가 정밀도를 잃는 범위면 계정을 오인하지 않도록 거절합니다.
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
        throw new LoginFailure('KAKAO_USER_ID_INVALID');
      }
      return String(id);
    } catch (error: unknown) {
      if (error instanceof LoginFailure) throw error;
      throw new LoginFailure(`KAKAO_REQUEST_${errorCode(error)}`);
    }
  }
}

@Controller()
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(private readonly auth: AuthService) {}

  @Get('auth/kakao/start')
  async start(@Res() response: HttpResponse) {
    const config = kakaoConfig();
    if (!config) return response.redirect(302, `${appOrigin()}/?login=unavailable`);
    try {
      const { browserValue, authorizeUrl } = await this.auth.startLogin(config);
      response.setHeader('Set-Cookie', cookieHeader(LOGIN_COOKIE, browserValue, LOGIN_COOKIE_PATH, LOGIN_TTL_SECONDS));
      return response.redirect(302, authorizeUrl);
    } catch (error: unknown) {
      this.logger.error(`Kakao login start failed: ${errorCode(error)}`);
      return response.redirect(302, `${appOrigin()}/?login=failed`);
    }
  }

  @Get('auth/kakao/callback')
  async callback(@Req() request: HttpRequest, @Res() response: HttpResponse) {
    const cookies = [cookieHeader(LOGIN_COOKIE, '', LOGIN_COOKIE_PATH, 0)];
    const config = kakaoConfig();
    const state = queryValue(request, 'state');
    const code = queryValue(request, 'code');
    const browserValue = readCookie(request, LOGIN_COOKIE);
    try {
      if (!config) throw new LoginFailure('NOT_CONFIGURED');
      if (queryValue(request, 'error')) throw new LoginFailure('PROVIDER_DENIED');
      if (!state || !code || !browserValue) throw new LoginFailure('MISSING_PARAMETER');
      const token = await this.auth.completeLogin(
        config, state, browserValue, code, readCookie(request, SESSION_COOKIE),
      );
      cookies.push(cookieHeader(SESSION_COOKIE, token, '/', SESSION_TTL_SECONDS));
      response.setHeader('Set-Cookie', cookies);
      return response.redirect(302, `${appOrigin()}/`);
    } catch (error: unknown) {
      const reason = error instanceof LoginFailure ? error.reason : `DATABASE_${errorCode(error)}`;
      this.logger.warn(`Kakao login rejected: ${reason}`);
      response.setHeader('Set-Cookie', cookies);
      return response.redirect(302, `${appOrigin()}/?login=failed`);
    }
  }

  @Get('me')
  async me(@Req() request: HttpRequest) {
    const token = readCookie(request, SESSION_COOKIE);
    if (!token) throw new UnauthorizedException('로그인이 필요합니다.');
    let user: SessionUserRow | undefined;
    try {
      user = await this.auth.sessionUser(token);
    } catch (error: unknown) {
      this.logger.error(`Session lookup failed: ${errorCode(error)}`);
      throw new ServiceUnavailableException('로그인 상태를 확인할 수 없습니다.');
    }
    if (!user) throw new UnauthorizedException('로그인이 필요합니다.');
    return { userId: user.id, provider: 'kakao', role: user.role };
  }

  @Post('auth/logout')
  @HttpCode(204)
  async logout(@Req() request: HttpRequest, @Res({ passthrough: true }) response: HttpResponse) {
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== appOrigin()) throw new ForbiddenException('허용되지 않은 요청입니다.');
    const token = readCookie(request, SESSION_COOKIE);
    if (token) {
      try {
        await this.auth.endSession(token);
      } catch (error: unknown) {
        this.logger.error(`Logout failed: ${errorCode(error)}`);
        throw new ServiceUnavailableException('로그아웃을 처리할 수 없습니다.');
      }
    }
    response.setHeader('Set-Cookie', cookieHeader(SESSION_COOKIE, '', '/', 0));
  }
}
