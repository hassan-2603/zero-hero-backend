# Zero Hero — Trading Backend & Strategy Engine

Node.js + TypeScript + Express + PostgreSQL + WebSocket backend implementing the **Zero Hero Expiry-Day Option Buying Strategy (`VS[0]`)** for NIFTY & SENSEX with 4-account Zebu MYNT parallel execution.

## Setup

```bash
npm install
cp .env.example .env
npm run migrate:up
npm run build
npm start
```

## Tests

```bash
npm test
```
