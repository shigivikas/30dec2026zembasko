# ZEMBASKO

ZEMBASKO is a grocery and ready-to-eat food delivery web app built with Node.js, Express, EJS, SQLite, and Stripe. It supports account registration and login, browsing and filtering products, cart management, checkout, order tracking, cash or card payment, and vendor order views.

## Prerequisites

- Node.js
- npm

## Setup

1. Install dependencies:

   ```powers
   npm install
   ```

2. Copy `.env.example` to `.env` and provide local values:

   ```powers
   Copy-Item .env.example .env
   ```

3. Set `SESSION_SECRET` to a random string of at least 32 characters. Set `STRIPE_SECRET_KEY` to a Stripe sandbox key when testing card payments.

4. Start the app:

   ```powers
   npm start
   ```

For development with automatic restarts:

```powers
npm run dev
```

Open `http://localhost:3000` by default.

## Tests

Run the test suite with:

```powers
npm test
```

## Vercel deployment

Set `SESSION_SECRET` to a random string of at least 32 characters in the Vercel project environment variables. The local `.env` file is ignored and is not deployed. Set `BASE_URL` to the deployment URL to enable Stripe Checkout.

Vercel's writable filesystem is temporary, so the app stores SQLite data under `/tmp` there. Data may be lost between function instances or cold starts; use a persistent external database for production.

## Payments

Payments are for Stripe sandbox testing only. Use test card `4242 4242 4242 4242` with a future expiration date and any valid CVC and postal code. Do not use production payment keys or real card data.
