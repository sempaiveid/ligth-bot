import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Chromium для обхода защиты сайта ДТЭК — не бандлить, а положить в функцию как есть
  serverExternalPackages: ["@sparticuz/chromium", "puppeteer-core"],
  outputFileTracingIncludes: {
    "/api/**": ["./node_modules/@sparticuz/chromium/bin/**", "./assets/**"], // + шрифты для картинок и аватарка
  },
};

export default nextConfig;
