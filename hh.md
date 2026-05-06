# Swiftlyr Microservice Architecture

> How we integrated microservices, inter-service communication patterns, architectural decisions, and interview preparation.

---

## Architecture Overview

Swiftlyr uses a **modular monolith + dedicated microservice** hybrid architecture. Instead of splitting every domain into its own service, we keep the main business logic in `core-server` (a well-modularized NestJS app) and extract only the **computationally distinct or independently scalable** concerns into separate services.

```
┌──────────────────────────────────────────────────────────────────┐
│                        Clients                                   │
│   Web Portal (React)  │  Mobile App  │  Vendor Portal            │
└──────────┬───────────────────┬──────────────────┬────────────────┘
           │ GraphQL/WS        │ REST/GraphQL      │ REST
           ▼                   ▼                   ▼
┌──────────────────────────────────────────────────────────────────┐
│                   AWS Application Load Balancer                  │
│         path: /            │           path: /locations           │
└──────────┬─────────────────────────────────┬─────────────────────┘
           ▼                                 ▼
┌─────────────────────┐           ┌─────────────────────┐
│    core-server       │  HTTP/    │  location-service    │
│    (NestJS+Fastify)  │──REST───▶│  (NestJS)            │
│                      │  +API Key│                      │
│  - Auth (Cognito)    │          │  - Geofence CRUD     │
│  - Dispatches        │          │  - Route calculation  │
│  - Drivers           │          │  - HERE Maps API      │
│  - Timecards         │          │  - HERE Tracking      │
│  - Tickets           │          │  - Kafka (planned)    │
│  - Organizations     │          │                      │
│  - Jobs/Projects     │          │  Auth: API Key Guard  │
│  - Notifications     │          │  Scaling: independent │
│  - PDF/Excel Gen     │          └─────────────────────┘
│  - Mobile Sync       │
│  - Feature Flags     │
│  - Ticket Extraction │
│    (AWS Bedrock)     │
└──────────┬───────────┘
           │
    ┌──────┴──────────────────────────────┐
    ▼                                     ▼
┌─────────────┐                  ┌──────────────┐
│  PostgreSQL  │                  │    Redis      │
│  + PostGIS   │                  │  (ElastiCache)│
│              │                  │              │
│  Shared DB   │                  │  - Cache     │
│  (TypeORM)   │                  │  - BullMQ    │
│              │                  │  - PubSub    │
└─────────────┘                  └──────────────┘
```

---

## Services Breakdown

### core-server (Main API)

| Aspect | Detail |
|--------|--------|
| **Type** | Load Balanced Web Service (AWS Copilot) |
| **Framework** | NestJS 10 + Fastify |
| **API** | GraphQL (Apollo Server) + REST endpoints |
| **Auth** | AWS Cognito JWT + refresh tokens (HTTP-only cookies) |
| **CPU/Memory** | 1024 CPU units / 3072 MiB |
| **Auto-scaling** | 1–10 tasks, scales on CPU (65%), memory (75%), request count |
| **Port** | 3000 (container) → ALB path `/` |

Houses ~30+ domain modules (dispatches, drivers, timecards, tickets, organizations, etc.) following modular monolith principles. Each module has its own service, resolver, entity, DTOs, and event listeners.

### location-service (Geolocation Microservice)

| Aspect | Detail |
|--------|--------|
| **Type** | Load Balanced Web Service (AWS Copilot) |
| **Framework** | NestJS (Express) |
| **API** | REST (Swagger documented) |
| **Auth** | API Key (`x-api-key` header) |
| **CPU/Memory** | 256 CPU units / 512 MiB |
| **Scaling** | Fixed count (1 task) |
| **Port** | 3000 (container) → ALB path `/locations` |
| **Network** | Service Connect enabled for intra-environment traffic |

Dedicated to geospatial operations: geofence management via HERE Tracking API, route calculation via HERE Routing API. Has its own Redis connection for BullMQ queues.

---

## Communication Patterns

### 1. Synchronous HTTP (core-server → location-service)

The primary inter-service communication is **synchronous REST over HTTP** using `@nestjs/axios` (`HttpModule`).

**How it works:**

```typescript
// core-server: locations.module.ts
@Module({
  imports: [
    HttpModule.registerAsync({
      inject: [ENVALID],
      useFactory: (env: Config) => ({
        baseURL: env.LOCATION_SERVICE, // e.g., http://location-service:3000/locations
        headers: {
          'x-api-key': env.API_KEY, // Shared API key for service auth
        },
      }),
    }),
  ],
})
export class LocationsModule {}
```

**Authentication between services:** Simple API key in `x-api-key` header. The `location-service` uses `ApiKeyGuard` from `@swiftlyr/nest-common` as a global guard to validate every incoming request.

**Service discovery:** In AWS Copilot with Service Connect, services are discoverable via internal DNS names (e.g., `http://location-service.{env}.{app}.local`). Locally, `LOCATION_SERVICE` env var points to `http://localhost:6300/locations`.

**When this pattern is used:**
- Creating/updating geofences on dispatch creation
- Calculating routes between locations
- Fetching travel time estimates from HERE Routing API

```typescript
// core-server: dispatch-queue.consumer.ts — calling location-service for route calculation
const response = await firstValueFrom(
  this.httpService.post('/routing/calculate', routePayload)
);
```

### 2. Async Job Processing (BullMQ + Redis)

Heavy or background work is offloaded to **BullMQ queues** backed by Redis. This is the primary async communication within each service.

**Architecture:**

```
Service → Producer → Redis Queue → Consumer → Process Job
```

**Pattern:**

```typescript
// Producer: enqueue work
@Injectable()
export class DispatchQueueProducer extends BaseProducer {
  constructor(@InjectQueue('DISPATCH_QUEUE') private queue: Queue) {
    super(DispatchQueueProducer.name);
  }

  async calculateEstimatedCompletionTime(data: TravelTimeEstimationJobData) {
    await this.addJob(this.queue, 'CALCULATE_ESTIMATED_COMPLETION_TIME', data, {
      priority: 'normal',
      attempts: 3,
    });
  }
}

// Consumer: process work
@Processor({ name: 'DISPATCH_QUEUE' })
export class DispatchQueueConsumer extends BaseProcessor {
  async process(job: Job) {
    switch (job.name) {
      case 'CHECK_DISPATCH_COMPLETION_JOB':
        await this.checkAndCompleteDispatches();
        break;
      case 'CALCULATE_ESTIMATED_COMPLETION_TIME_JOB':
        await this.calculateEstimatedCompletionTime(job.data);
        break;
    }
  }
}
```

**Shared base classes** from `@swiftlyr/nest-common`:
- `BaseProducer` — priority mapping, deduplication, standard logging
- `BaseProcessor` — lifecycle logging, Sentry error capture

**Default job options:**
- 3 retry attempts with exponential backoff (1s base)
- Jobs removed on completion
- Priority levels: `high` (25), `normal` (5), `low` (1)

**Where queues are used:**
- Dispatch status transitions (cron: every 10 min)
- Travel time estimation (calls location-service HTTP)
- Timecard segment anomaly detection
- Invitation email processing
- Notification delivery

### 3. In-Process Event Bus (EventEmitter2)

For **intra-service** decoupled communication within `core-server`, we use `@nestjs/event-emitter` (backed by `EventEmitter2`).

**Pattern:**

```typescript
// Emitter: service publishes event after state change
@Transactional()
async updateLocation(id: number, input: UpdateLocationInput) {
  const location = await this.repo.save(input);
  // Fire-and-forget event after transaction commits
  runOnTransactionComplete(() => {
    this.eventEmitter.emit(LOCATION_EVENTS.VERSIONED, {
      oldLocationId: id,
      newLocationId: location.id,
    });
  });
  return location;
}

// Listener: separate class reacts to the event
@Injectable()
export class DispatchEventListener {
  @OnEvent(LOCATION_EVENTS.VERSIONED, { async: true })
  async handleLocationVersioned(payload: { oldLocationId: number; newLocationId: number }) {
    await this.dispatchesService.handleLocationVersioned(payload);
  }

  @OnEvent(DISPATCH_EVENTS.DISPATCHED, { async: true })
  async handleDispatchDispatched(payload: DispatchDispatchedEventPayload) {
    await this.dispatchesService.handleDispatchDispatched(payload);
  }

  @OnEvent(PRE_TRIP_EVENTS.CREATED, { async: true, nextTick: true })
  async transitionToInProgress(payload: PreTripInspectionEventPayload) {
    await this.dispatchesService.transitionToInProgress(payload);
  }
}
```

**Key details:**
- Events fire `{ async: true }` to avoid blocking the caller
- `nextTick: true` defers to next event loop tick (ensures transaction committed)
- `runOnTransactionComplete()` from `typeorm-transactional` ensures events fire only after DB commit
- Events are typed with domain-specific payload interfaces

**Event domains:** Location versioning, dispatch status changes, pre-trip inspections, driver assignments, mobile sync, ticket creation.

### 4. GraphQL Subscriptions (Redis PubSub → WebSocket)

Real-time updates to connected clients use **GraphQL subscriptions** backed by **Redis PubSub**.

**Infrastructure:**

```typescript
// redis-pubsub.provider.ts
@Injectable()
export class RedisPubSubProvider {
  static provider(): Provider {
    return {
      provide: pubSubToken(),
      useFactory: (redisClient: Redis | Cluster) => {
        // Separate connections for publisher and subscriber (Redis requirement)
        const publisherConnection = redisClient.duplicate();
        const subscriberConnection = redisClient.duplicate();
        return new RedisPubSub({ publisher: publisherConnection, subscriber: subscriberConnection });
      },
      inject: [REDIS_CLUSTER],
    };
  }
}
```

**Usage in resolvers:**

```typescript
@Resolver(() => DriverNotification)
export class DriverNotificationsResolver {
  constructor(
    private readonly service: DriverNotificationsService,
    @InjectPubSub() private readonly pubSub: PubSub
  ) {}

  @Subscription(() => DriverNotification, {
    filter: (payload, variables) =>
      variables.input.driverId == payload.driverNotificationAdded.driverId,
  })
  driverNotificationAdded(@Args('input') input: DriverNotificationSubscriptionInput) {
    return this.pubSub.asyncIterableIterator('driverNotificationAdded');
  }
}

// In the service — publish event
await this.pubSub.publish('driverNotificationAdded', {
  driverNotificationAdded: notification,
});
```

**Where subscriptions are used:**
- Driver notification delivery (mobile app receives push in real-time)
- Dispatch status updates (web portal live updates)
- Dispatch driver assignment changes

### 5. Kafka (Planned — HERE Maps Event Streaming)

The location-service has a **commented-out Kafka consumer** for real-time event streaming from HERE Maps Tracking platform. The infrastructure code is in place:

```typescript
// location-service: main.ts (currently disabled)
app.connectMicroservice<MicroserviceOptions>({
  transport: Transport.KAFKA,
  options: {
    client: {
      brokers: endpoint.bootstrapServers.map(s => `${s.hostname}:${s.port}`),
      ssl: true,
      sasl: { mechanism: 'oauthbearer', oauthBearerProvider: ... },
    },
    consumer: { groupId: `${endpoint.consumerGroupPrefix};location-service` },
  },
});
```

This will enable receiving real-time vehicle location updates from HERE without polling.

---

## Communication Pattern Summary

| Pattern | Direction | Use Case | Sync/Async | Technology |
|---------|-----------|----------|------------|------------|
| HTTP REST | core-server → location-service | Geofence CRUD, route calculation | Synchronous | `@nestjs/axios` + API Key |
| BullMQ Queues | Within each service | Background jobs, cron, heavy processing | Asynchronous | BullMQ + Redis |
| Event Bus | Within core-server | Domain event reactions, decoupled modules | Async (in-process) | `@nestjs/event-emitter` |
| GraphQL Subscriptions | Server → Client | Real-time UI updates | Async (push) | Redis PubSub + WebSocket |
| Kafka (planned) | HERE → location-service | Real-time vehicle tracking | Async (streaming) | `@nestjs/microservices` Kafka transport |

---

## Why These Choices?

### Why Modular Monolith + Microservice (not full microservices)?

| Factor | Decision |
|--------|----------|
| **Team size** | Small team — a monorepo with modular monolith reduces operational overhead of managing 10+ services |
| **Domain coupling** | Most business domains (dispatches, drivers, timecards, tickets) share the same database and transactional boundaries — splitting them would require distributed transactions |
| **Separate concern** | Location/geolocation is computationally distinct (HERE API calls, GeoJSON processing) and benefits from independent scaling and failure isolation |
| **Deployment speed** | Nx affected builds ensure only changed services deploy, giving us microservice-like deploy independence |

### Why HTTP between services (not message queue)?

| Factor | Decision |
|--------|----------|
| **Simplicity** | Only 2 services — HTTP is the simplest protocol to implement and debug |
| **Request-response** | Geofence/route operations need synchronous results (create geofence → return ID) |
| **Latency** | Internal ALB (Service Connect) latency is <1ms — HTTP overhead is negligible |
| **Fallback plan** | If location-service is down, core-server catches the error and retries or fails gracefully |

### Why BullMQ (not SQS/RabbitMQ)?

| Factor | Decision |
|--------|----------|
| **Redis already required** | We need Redis for caching and PubSub — BullMQ reuses the same infrastructure |
| **Priority queues** | BullMQ has built-in priority support (critical for high-priority dispatch updates) |
| **Cron jobs** | Built-in repeatable/scheduled jobs (dispatch completion checks every 10 min) |
| **NestJS integration** | First-class `@nestjs/bullmq` module with decorators |
| **Monitoring** | Bull Board dashboard for queue inspection |

### Why EventEmitter (not Redis PubSub for internal events)?

| Factor | Decision |
|--------|----------|
| **Same process** | Events are within core-server — no need for network overhead |
| **Transaction safety** | `runOnTransactionComplete()` ensures events fire only after DB commit |
| **Type safety** | Typed payloads with TypeScript interfaces |
| **No persistence needed** | If the event is missed, the next scheduled job will catch up |

### Why Redis PubSub for GraphQL Subscriptions (not in-memory)?

| Factor | Decision |
|--------|----------|
| **Horizontal scaling** | With multiple core-server instances, events must propagate across all pods |
| **Already available** | Redis is already in the stack |
| **Reliability** | If a subscriber disconnects, they reconnect and the UI state refreshes |

---

## Infrastructure & Deployment

### AWS Copilot Architecture

```
AWS Copilot Application
├── Environment: dev
│   ├── core-server (Load Balanced Web Service, 1-10 tasks)
│   ├── location-service (Load Balanced Web Service, 1 task)
│   └── gotenberg (Sidecar for PDF generation)
├── Environment: staging
│   └── (same services)
└── Environment: production
    └── (same services, higher task counts)
```

### Shared Resources

| Resource | Scope | Used By |
|----------|-------|---------|
| PostgreSQL (RDS + PostGIS) | Per environment | core-server only |
| Redis (ElastiCache) | Per environment | Both services |
| S3 Bucket | Per environment | core-server (file storage) |
| Cognito User Pool | Shared | core-server (auth) |

### Service Connect (Internal Networking)

AWS Copilot Service Connect provides internal DNS-based service discovery. The `location-service` manifest enables `network.connect: true`, making it accessible to `core-server` via internal hostname without going through the public ALB.

---

## Interview Questions & Answers

### Architecture & Design

**Q: Why didn't you go full microservices?**
> We evaluated full microservices but our team size (small) and domain coupling (dispatches, drivers, timecards all share transactional boundaries) made a modular monolith more practical. We extracted only location-service because geospatial operations are computationally distinct, have different scaling needs (CPU-bound HERE API calls), and benefit from independent deployment. This avoids the distributed transaction problem while still getting independent scalability where it matters.

**Q: How do your services communicate?**
> We use 4 patterns: (1) Synchronous HTTP/REST with API key auth for core-server → location-service calls (geofence CRUD, route calculation). (2) BullMQ queues on Redis for async background jobs within each service (dispatch status checks, travel time estimation). (3) In-process EventEmitter2 for decoupled domain events within core-server (location versioning triggers dispatch updates). (4) GraphQL subscriptions via Redis PubSub for real-time client updates over WebSocket.

**Q: How do you handle service discovery?**
> AWS Copilot Service Connect provides internal DNS-based discovery. Each service registers a hostname, and other services resolve it automatically. In local development, we use environment variables (`LOCATION_SERVICE=http://localhost:6300/locations`).

**Q: What happens if location-service goes down?**
> Core-server catches HTTP errors from location-service and handles them gracefully — geofence operations fail with a `BadGatewayException` returned to the client. Critical dispatch operations are retried via BullMQ (3 attempts with exponential backoff). The system degrades gracefully — dispatches can still be created without geofences, and route calculations are retried when the service recovers.

**Q: Why not use gRPC instead of REST between services?**
> REST was chosen for simplicity — we have only 2 services with straightforward request-response patterns. gRPC would add protobuf compilation, code generation, and debugging complexity with minimal performance benefit since our internal network latency is <1ms. If we scaled to 5+ services with high-throughput streaming needs, we'd consider gRPC.

### Messaging & Queues

**Q: Why BullMQ over SQS or RabbitMQ?**
> Three reasons: (1) Redis was already required for caching and PubSub, so BullMQ adds zero infrastructure. (2) Built-in priority queues, cron jobs, and rate limiting. (3) First-class NestJS integration with `@nestjs/bullmq`. SQS would require managing a separate AWS service, and RabbitMQ would need its own cluster.

**Q: How do you handle failed jobs?**
> All queue consumers extend `BaseProcessor` which logs lifecycle events and captures failures to Sentry. Default retry: 3 attempts with exponential backoff (1s, 2s, 4s). Failed jobs are kept (last 10) for debugging. For critical jobs like dispatch status checks, we have cron-based catch-up jobs that run every 10 minutes to fix any state that was missed.

**Q: How do you prevent duplicate job processing?**
> `BaseProducer` provides `addJobWithDeduplication()` which uses BullMQ's `jobId` option. If a job with the same ID already exists in the queue, it's silently skipped. For cron jobs, we use fixed `jobId` values (e.g., `dispatch-completion-check-scheduled`).

**Q: Explain your event-driven architecture.**
> Within core-server, we use NestJS EventEmitter2 for loose coupling. When a location is versioned, the `LocationsService` emits `LOCATION_EVENTS.VERSIONED`. The `DispatchEventListener` subscribes to this event and updates all dispatches referencing that location. Events are fired asynchronously (`{ async: true }`) and only after the database transaction commits (`runOnTransactionComplete()`). This prevents cascade failures and ensures data consistency.

### Real-time Features

**Q: How do GraphQL subscriptions work in a multi-instance environment?**
> We use Redis PubSub as the subscription transport. When a service instance publishes an event (e.g., `driverNotificationAdded`), Redis broadcasts it to all subscriber connections across all instances. Each GraphQL WebSocket connection filters events using the `filter` function (e.g., `driverId` match). We create separate Redis connections for publisher and subscriber (Redis requirement).

**Q: How do you handle WebSocket scaling?**
> Each core-server instance maintains its own WebSocket connections. Redis PubSub ensures events reach all instances. AWS ALB supports WebSocket connections natively with sticky sessions. On scale-down, clients reconnect automatically and the UI re-fetches current state via GraphQL query.

### Data & Transactions

**Q: How do you handle transactions across modules?**
> We use `typeorm-transactional` with the `@Transactional()` decorator. This propagates the transaction context across service calls within the same request, so multiple repository operations within a single service call share one transaction. We explicitly avoid distributed transactions — if an operation spans services (e.g., create dispatch + create geofence), the geofence creation is a separate HTTP call, and we handle partial failure with compensation logic.

**Q: Why a shared database instead of database-per-service?**
> Our domains have strong relational integrity needs (dispatches reference drivers, locations, customers, jobs, projects). A shared database gives us: (1) Foreign key constraints for data integrity. (2) JOIN queries for complex reporting. (3) Single migration pipeline. The location-service does NOT share the database — it uses HERE Maps APIs as its data store, which is the correct pattern for an extracted service.

### Security

**Q: How do you secure inter-service communication?**
> The location-service is behind an API Key guard (`ApiKeyGuard` from `@swiftlyr/nest-common`). Core-server includes the API key in every request header. In AWS, services communicate via internal Service Connect networking (not exposed to public internet). The API key is stored in AWS SSM Parameter Store and injected as an environment secret.

**Q: How does authentication work end-to-end?**
> Users authenticate via AWS Cognito (OAuth2 + JWT). The frontend stores access tokens and sends them in the `Authorization` header. Core-server validates JWTs using `CognitoAuthGuard`. Refresh tokens are stored in HTTP-only secure cookies. The location-service doesn't handle user auth — it's an internal service authenticated by API key only.

### Scalability & Resilience

**Q: How do you handle scaling?**
> Core-server auto-scales 1–10 tasks based on CPU (65%), memory (75%), and request count. Scale-out is fast (30s cooldown), scale-in is slow (60s) to avoid thrashing. Location-service runs at fixed scale since geofence operations are infrequent. Redis is AWS ElastiCache (clustered in production) for high availability. PostgreSQL is RDS with read replicas if needed.

**Q: What resilience patterns do you use?**
> (1) `nestjs-resilience` in location-service for deduplication (`DedupeStrategy`) on HERE API calls. (2) BullMQ retry with exponential backoff for queue failures. (3) Health checks (`/healthz`) for both services with BullMQ health indicators. (4) Sentry error tracking with automatic alerting. (5) Graceful shutdown hooks to drain connections and finish in-flight jobs.

**Q: What would you change if traffic increased 100x?**
> (1) Add read replicas for PostgreSQL and route read queries there. (2) Add Redis cluster nodes. (3) Consider extracting notification delivery into its own service (high volume, independent scaling). (4) Enable Kafka for location-service to process real-time vehicle tracking events (infrastructure already scaffolded). (5) Add response caching at Apollo Server level (already using `@CacheControl` decorators). (6) Consider CQRS for reporting queries.

### Monitoring & Debugging

**Q: How do you monitor the system?**
> (1) **Sentry** for error tracking with automatic capture in queue processors. (2) **nestjs-pino** structured logging with request IDs (`x-request-id` header propagated). (3) **Bull Board** dashboard for queue monitoring. (4) **AWS CloudWatch** for ECS metrics, ALB metrics, and RDS performance. (5) **Health endpoints** checked by ALB and monitored by uptime tools.

**Q: How do you trace a request across services?**
> Each request gets a UUID via Fastify's `genReqId` (or the incoming `x-request-id` header). This ID is logged with every pino log entry. When core-server calls location-service, the request ID can be propagated in headers. In CloudWatch, we can search by request ID to see the full trace across services.
