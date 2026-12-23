import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(private readonly configService: ConfigService) {}

  async sendOtpEmail(email: string, code: string, ttlMinutes: number): Promise<void> {
    const nodeEnv = (this.configService.get<string>('NODE_ENV') ?? 'development').trim().toLowerCase();
    const isProd = nodeEnv === 'production';

    const logOtpFlag = this.configService.get<string>('LOG_OTP_IN_LOGS')?.trim().toLowerCase();
    const shouldLogOtp =
      logOtpFlag === 'true' || (!isProd && logOtpFlag !== 'false');

    if (shouldLogOtp) {
      this.logger.log(`[EMAIL OTP] To: ${email} | Code: ${code} (expires in ${ttlMinutes}m)`);
    }

    const provider = (this.configService.get<string>('MAIL_PROVIDER') ?? 'gmail')
      .trim()
      .toLowerCase();
    const smtpHost =
      this.configService.get<string>('SMTP_HOST')?.trim() ||
      (provider === 'gmail' ? 'smtp.gmail.com' : '');
    const smtpUser = this.configService.get<string>('SMTP_USER')?.trim() ?? '';
    const smtpPass = this.configService.get<string>('SMTP_PASS')?.trim() ?? '';
    const configuredFrom = this.configService.get<string>('MAIL_FROM')?.trim();
    const from =
      configuredFrom && configuredFrom.length > 0
        ? configuredFrom
        : smtpUser
          ? `FUD Campus Bike <${smtpUser}>`
          : 'FUD Campus Bike <no-reply@fudbike.edu.ng>';

    if (!smtpHost || !smtpUser || !smtpPass) {
      if (isProd) {
        this.logger.error(
          'Gmail/SMTP credentials (SMTP_HOST, SMTP_USER, SMTP_PASS) are not configured in production; OTP email could not be sent.',
        );
      } else {
        this.logger.warn(
          'Gmail SMTP credentials (SMTP_USER / SMTP_PASS) are not set yet — using logged OTP only.',
        );
      }
      return;
    }

    const isGmail = provider === 'gmail' || smtpHost.toLowerCase() === 'smtp.gmail.com';
    const port = Number(this.configService.get<string>('SMTP_PORT') ?? (isGmail ? 465 : 587));

    const transporter = nodemailer.createTransport(
      isGmail
        ? {
            service: 'gmail',
            host: 'smtp.gmail.com',
            port,
            secure: port === 465,
            auth: {
              user: smtpUser,
              pass: smtpPass,
            },
          }
        : {
            host: smtpHost,
            port,
            secure: port === 465,
            auth: {
              user: smtpUser,
              pass: smtpPass,
            },
          },
    );

    try {
      await transporter.sendMail({
        from,
        to: email,
        subject: `${code} is your FUD Campus Bike sign-in code`,
        text: `Your FUD Campus Bike verification code is ${code}. It expires in ${ttlMinutes} minutes. If you did not request this code, ignore this email.`,
        html: `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #10201A; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #DBE5DA; border-radius: 6px;">
            <p style="margin: 0 0 8px; font-size: 13px; font-weight: 700; color: #0F6B3E; letter-spacing: 0.04em;">FUD CAMPUS BIKE</p>
            <h2 style="margin: 0 0 12px; font-size: 20px;">Your Sign-In Code</h2>
            <p style="margin: 0 0 16px; font-size: 14px; color: #3A4A43;">Enter the 6-digit verification code below to sign in:</p>
            <div style="background: #F6F7F4; border: 1px solid #DBE5DA; border-radius: 6px; padding: 16px; text-align: center; font-size: 30px; font-weight: 700; letter-spacing: 0.25em; color: #0A4A2B;">
              ${code}
            </div>
            <p style="margin: 16px 0 0; font-size: 12px; color: #566860;">This code expires in ${ttlMinutes} minutes. If you did not request it, you can safely ignore this email.</p>
          </div>
        `,
      });
    } catch (error) {
      this.logger.error(
        `Failed to deliver OTP email to ${email} via ${smtpHost}: ${(error as Error).message}`,
      );
      if (isProd && !shouldLogOtp) {
        throw error;
      }
    }
  }
}
