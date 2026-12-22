import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';

export interface VerifiedGoogleAccount {
  sub: string;
  email: string;
  fullName: string | null;
}

@Injectable()
export class GoogleTokenVerifier {
  private readonly client: OAuth2Client;

  constructor(private readonly configService: ConfigService) {
    this.client = new OAuth2Client();
  }

  async verify(idToken: string): Promise<VerifiedGoogleAccount> {
    const audience = this.configService
      .get<string>('GOOGLE_CLIENT_ID')
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    if (!audience || audience.length === 0) {
      throw new UnauthorizedException('Google Sign-In is not configured on the server');
    }

    try {
      const ticket = await this.client.verifyIdToken({
        idToken,
        audience,
      });
      const payload = ticket.getPayload();
      if (!payload || !payload.sub || !payload.email || !payload.email_verified) {
        throw new UnauthorizedException('Google account email is not verified');
      }
      return {
        sub: payload.sub,
        email: payload.email.toLowerCase(),
        fullName: payload.name ?? null,
      };
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      throw new UnauthorizedException('Invalid Google ID token');
    }
  }
}
