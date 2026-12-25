#!/usr/bin/env node
import { servePostgres } from "./serve-postgres-reader.mjs";

if (import.meta.main) await servePostgres(process.argv.slice(2), "service");
