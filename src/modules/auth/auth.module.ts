import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { EmailService } from './email.service';
import { GoogleTokenVerifier } from './google-token.verifier';

@Module({
  imports: [JwtModule.register({})],
  controllers: [AuthController],
  providers: [AuthService, EmailService, GoogleTokenVerifier],
  exports: [JwtModule, AuthService],
})
export class AuthModule {}
