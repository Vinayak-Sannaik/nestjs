// ConfigService is injected via DI → mockable in tests
// forRootAsync ensures config is resolved before TypeORM initializes
// config.ts gives you a structured config namespace (e.g. config.get('database.host')) you can use later
export default () => ({
  port: Number(process.env.PORT) || 4000,
  database: {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    username: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    name: process.env.DB_NAME,
  },
});
