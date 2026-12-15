import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { prisma } from '../../prisma/prisma';

@Injectable()
export class ExchangeRateService {
  private readonly logger = new Logger(ExchangeRateService.name);
  private readonly COINGECKO_API_URL = 'https://api.coingecko.com/api/v3';
  private rateCache = new Map<string, { rate: number; timestamp: number }>();
  private readonly CACHE_DURATION_MS = 3600000; // 1 hour

  constructor(private readonly httpService: HttpService) {}

  async getNairaToUSDCRate(fallbackRate?: number): Promise<number> {
    return this.getRate('usdc', fallbackRate);
  }

  async getNairaToUSDTRate(fallbackRate?: number): Promise<number> {
    return this.getRate('usdt', fallbackRate);
  }

  private async getRate(currency: string, fallbackRate?: number): Promise<number> {
    const normalizedCurrency = currency.toLowerCase();

    const storedRate = await this.getStoredRate(normalizedCurrency);
    if (storedRate > 0) {
      return storedRate;
    }

    const cached = this.rateCache.get(normalizedCurrency);
    if (cached && Date.now() - cached.timestamp < this.CACHE_DURATION_MS) {
      return cached.rate;
    }

    const coinId = this.getCoinId(normalizedCurrency);
    if (coinId) {
      try {
        const response = await firstValueFrom(
          this.httpService.get(`${this.COINGECKO_API_URL}/simple/price`, {
            params: {
              ids: coinId,
              vs_currencies: 'ngn',
            },
          }),
        );
        const rate = Number(response.data?.[coinId]?.ngn);
        if (Number.isFinite(rate) && rate > 0) {
          this.rateCache.set(normalizedCurrency, { rate, timestamp: Date.now() });
          return rate;
        }
        this.logger.warn(`No valid ${normalizedCurrency} rate in Coingecko response`);
      } catch (error) {
        this.logger.error(
          `Failed to fetch ${normalizedCurrency} rate from Coingecko: ${error?.message}`,
        );
      }
    } else {
      this.logger.warn(`Unknown currency: ${normalizedCurrency}`);
    }

    const configuredFallback = this.resolveFallbackRate(normalizedCurrency, fallbackRate);
    if (configuredFallback > 0) {
      this.logger.warn(
        `Using configured fallback ${normalizedCurrency} rate: ${configuredFallback} NGN per unit`,
      );
      return configuredFallback;
    }

    this.logger.error(`No exchange rate available for ${normalizedCurrency}`);
    return 0;
  }

  private async getStoredRate(currency: string): Promise<number> {
    const fromCurrencies =
      currency === 'usd' ? ['USD'] : [currency.toUpperCase(), 'USD'];

    for (const fromCurrency of fromCurrencies) {
      try {
        const row = await prisma.exchangeRate.findFirst({
          where: {
            fromCurrency: { equals: fromCurrency, mode: 'insensitive' },
            toCurrency: { equals: 'NGN', mode: 'insensitive' },
            rate: { gt: 0 },
          },
          orderBy: { updatedAt: 'desc' },
        });
        const rate = Number(row?.rate);
        if (Number.isFinite(rate) && rate > 0) {
          return rate;
        }
      } catch (error) {
        this.logger.error(
          `Failed to read ${fromCurrency}->NGN exchange rate from database: ${error?.message}`,
        );
        break;
      }
    }

    return 0;
  }

  private resolveFallbackRate(currency: string, override?: number): number {
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
      return override;
    }

    const envKeys: Record<string, string[]> = {
      usdc: ['NGN_USDC_FALLBACK_RATE', 'NGN_USD_FALLBACK_RATE'],
      usdt: ['NGN_USDT_FALLBACK_RATE', 'NGN_USD_FALLBACK_RATE'],
      usd: ['NGN_USD_FALLBACK_RATE'],
    };
    for (const key of envKeys[currency] ?? []) {
      const value = Number(process.env[key]);
      if (Number.isFinite(value) && value > 0) {
        return value;
      }
    }

    return 0;
  }

  private getCoinId(currency: string): string | null {
    const mapping: Record<string, string> = {
      usdc: 'usd-coin',
      usdt: 'tether',
      btc: 'bitcoin',
      eth: 'ethereum',
    };

    return mapping[currency.toLowerCase()] || null;
  }

  clearCache(): void {
    this.rateCache.clear();
    this.logger.log('Exchange rate cache cleared');
  }
}
