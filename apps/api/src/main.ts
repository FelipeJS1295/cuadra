import 'reflect-metadata';
import { setDefaultResultOrder } from 'node:dns';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

// En el VPS se sale a internet preferentemente por IPv6: el SII (entrada a Boleta electrónica)
// bloquea la IPv4 del servidor. Si un sitio no tiene IPv6, se usa IPv4 como siempre.
if (process.env.PREFER_IPV6 === 'true') setDefaultResultOrder('ipv6first');

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Todas las rutas quedan bajo /api (ej: /api/health)
  app.setGlobalPrefix('api');

  // credentials: true para que el navegador envíe la cookie de sesión
  app.enableCors({
    origin: process.env.WEB_ORIGIN ?? 'http://localhost:3200',
    credentials: true,
  });

  const port = Number(process.env.API_PORT ?? 4200);
  // Solo en 127.0.0.1: desde internet se entra únicamente por Nginx
  await app.listen(port, process.env.API_HOST ?? '127.0.0.1');
  Logger.log(`API escuchando en http://localhost:${port}/api`, 'Bootstrap');
}

await bootstrap();
