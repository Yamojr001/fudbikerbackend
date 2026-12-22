import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(private readonly configService: ConfigService) {}

  async sendOtpEmail(email: string, code: string, ttlMinutes: number): Promise<void> {
    const smtpHost = this.configService.get<string>('SMTP_HOST')?.trim();
    const from =
      this.configService.get<string>('MAIL_FROM') ?? 'FUD Campus Bike <no-reply@fudbike.edu.ng>';

    if (!smtpHost) {
      // Development fallback: never leak OTP in API response; log only in dev server output
      if (this.configService.get<string>('NODE_ENV') !== 'production') {
        this.logger.log(`[DEV EMAIL OTP] To: ${email} | Code: ${code} (expires in ${ttlMinutes}m)`);
      } else {
        this.logger.error('SMTP_HOST is not configured in production; OTP email could not be sent.');
      }
      return;
    }

    const port = Number(this.configService.get<string>('SMTP_PORT') ?? 587);
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port,
      secure: port === 465,
      auth: this.configService.get<string>('SMTP_USER')
        ? {
            user: this.configService.get<string>('SMTP_USER'),
            pass: this.configService.get<string>('SMTP_PASS'),
          }
        : undefined,
    });

    await transporter.sendMail({
      from,
      to: email,
      subject: `${code} is your FUD Campus Bike sign-in code`,
      text: `Your FUD Campus Bike verification code is ${code}. It expires in ${ttlMinutes} minutes. If you did not request this code, ignore this email.`,
    });
  }
}
