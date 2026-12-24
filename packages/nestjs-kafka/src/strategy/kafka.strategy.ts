import { Logger } from "@nestjs/common";
import {
  CustomTransportStrategy,
  KafkaHeaders,
  KafkaRetriableException,
  Server,
  Transport,
  WritePacket,
} from "@nestjs/microservices";
import {
  NO_EVENT_HANDLER,
  NO_MESSAGE_HANDLER,
} from "@nestjs/microservices/constants";
import { CODES, KafkaJS } from "@confluentinc/kafka-javascript";

import {
  firstValueFrom,
  isObservable,
  Observable,
  ReplaySubject,
  Subscription,
} from "rxjs";
import { KafkaContext, headersToMap } from "../context/kafka.context";
import type {
  KafkaDeserializer,
  KafkaSerializer,
  SerdePayload,
} from "../serde/kafka-serde.interface";
import {
  JsonKafkaDeserializer,
  JsonKafkaSerializer,
} from "../serde/json.serde";
import {
  hasSslConfig,
  toConsumerRdKafkaConfig,
  toGlobalRdKafkaConfig,
  toProducerRdKafkaConfig,
} from "../utils/rdkafka-config";
import { computeRetryDelay, getMaxRetries } from "../utils/retry.utils";
import { KAFKA_RETRY_EXTRAS_KEY } from "../decorators/kafka-retry.decorator";
import type { KafkaRetryOptions } from "../decorators/kafka-retry.decorator";
import {
  applyPostfix,
  DEFAULT_POSTFIX_SERVER,
  RDKAFKA_TRANSPORT,
} from "../constants/kafka.constants";
import type {
  KafkaOptions,
  KafkaStatus,
  NackState,
} from "../types/kafka.types";
import { KafkaStatus as Status } from "../types/kafka.types";
import { KafkaHandlerTimeoutError } from "../errors/kafka-handler-timeout.error";
import { isFatalConsumerMessage } from "../utils/kafka-fatal";

const RECONNECT_DISCONNECT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_POLL_INTERVAL_MS = 300000;
const REBALANCE_STALL_MARGIN_MS = 60000;
const MAX_TIMER_DELAY_MS = 2147483647;
const FATAL_LOG_MESSAGE_LIMIT = 200;

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;

const partitionKey = (topic: string, partition: number): string =>
  `${topic}:${partition}`;

interface RebalanceAssignmentFns {
  assign: (assignment: KafkaJS.TopicPartition[]) => void;
  unassign: (assignment: KafkaJS.TopicPartition[]) => void;
  assignmentLost?: () => boolean;
}

interface InFlightMessage {
  generation: number;
  handling: Promise<boolean>;
}

/** NestJS custom transport strategy backed by rdkafka via KafkaJS. */
export class KafkaStrategy
  extends Server<never, KafkaStatus>
  implements CustomTransportStrategy
{
  readonly transportId = Transport.KAFKA;
  protected readonly logger = new Logger(KafkaStrategy.name);

  private consumer: KafkaJS.Consumer | undefined;
  private producer: KafkaJS.Producer | undefined;
  private commitTimer: ReturnType<typeof setInterval> | undefined;
  private rebalanceStallTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingFatal = false;
  private pendingOffsets = new Map<string, KafkaJS.TopicPartitionOffsetAndMetadata>();
  private readonly inFlight = new Set<InFlightMessage>();
  private readonly partitionEpochs = new Map<string, number>();
  private readonly revokingPartitions = new Set<string>();
  private lastPartitionEpoch = 0;
  private commitQueue: Promise<void> = Promise.resolve();
  private failureCounts = new Map<string, number>();
  private closed = false;
  private reconnecting = false;
  private rebalancing = false;
  private generation = 0;
  private currentStatus: KafkaStatus = Status.DISCONNECTED;
  private readonly kafkaSerializer: KafkaSerializer;
  private readonly kafkaDeserializer: KafkaDeserializer;

  constructor(private readonly options: KafkaOptions) {
    super();
    this.kafkaSerializer = options.serializer ?? new JsonKafkaSerializer();
    this.kafkaDeserializer =
      options.deserializer ?? new JsonKafkaDeserializer();
    this._status$.subscribe((s) => {
      this.currentStatus = s;
    });
  }

  private kafkaSerialize(
    topic: string,
    data: unknown,
    headers?: KafkaJS.IHeaders,
  ): Promise<Buffer> {
    return this.kafkaSerializer.serialize(topic, data, headers);
  }

  private kafkaDeserialize(
    topic: string,
    payload: SerdePayload,
    headers?: KafkaJS.IHeaders,
  ): Promise<unknown> {
    return this.kafkaDeserializer.deserialize(topic, payload, headers);
  }

  public getStatus(): KafkaStatus {
    return this.currentStatus;
  }

  public async listen(callback: (err?: unknown) => void): Promise<void> {
    this.closed = false;
    try {
      await this.connect();
      callback();
    } catch (err) {
      this._status$.next(Status.FAILED);
      callback(err);
    }
  }

  private getRebalanceStallTimeoutMs(): number {
    const configured = this.options.rebalanceStallTimeoutMs;
    if (
      typeof configured === "number" &&
      Number.isFinite(configured) &&
      configured >= 0
    ) {
      return Math.min(configured, MAX_TIMER_DELAY_MS);
    }
    const maxPollIntervalMs =
      positiveNumber(this.options.consumer?.rebalanceTimeout) ??
      positiveNumber(this.options.consumerRdKafka?.maxPollIntervalMs) ??
      DEFAULT_MAX_POLL_INTERVAL_MS;
    return Math.min(
      maxPollIntervalMs * 2 + REBALANCE_STALL_MARGIN_MS,
      MAX_TIMER_DELAY_MS,
    );
  }

  private clearRebalanceStallTimer(): void {
    if (this.rebalanceStallTimer !== undefined) {
      clearTimeout(this.rebalanceStallTimer);
      this.rebalanceStallTimer = undefined;
    }
  }

  private armRebalanceStallTimer(isCurrent: () => boolean): void {
    if (!isCurrent()) return;
    this.clearRebalanceStallTimer();
    const timeoutMs = this.getRebalanceStallTimeoutMs();
    if (timeoutMs === 0) return;
    const timer = setTimeout(() => {
      if (this.rebalanceStallTimer === timer) {
        this.rebalanceStallTimer = undefined;
      }
      if (this.closed || this.reconnecting || !isCurrent()) return;
      this.logger.error(
        `Kafka consumer received no partition assignment for ${timeoutMs}ms, reconnecting`,
      );
      this.scheduleReconnect();
    }, timeoutMs);
    timer.unref?.();
    this.rebalanceStallTimer = timer;
  }

  private createConsumerLogger(
    onFatal: (message: string) => void,
    userLogger: KafkaJS.Logger | undefined,
  ): KafkaJS.Logger {
    let level: KafkaJS.logLevel = KafkaJS.logLevel.INFO;
    const consumerLogger: KafkaJS.Logger = {
      info: (message: string, extra?: object) => {
        if (userLogger) userLogger.info(message, extra);
        else if (level >= KafkaJS.logLevel.INFO) this.logger.log(message);
      },
      warn: (message: string, extra?: object) => {
        if (userLogger) userLogger.warn(message, extra);
        else if (level >= KafkaJS.logLevel.WARN) this.logger.warn(message);
      },
      error: (message: string, extra?: object) => {
        if (isFatalConsumerMessage(message)) onFatal(message);
        if (userLogger) userLogger.error(message, extra);
        else if (level >= KafkaJS.logLevel.ERROR) this.logger.error(message);
      },
      debug: (message: string, extra?: object) => {
        if (userLogger) userLogger.debug(message, extra);
        else if (level >= KafkaJS.logLevel.DEBUG) this.logger.debug(message);
      },
      namespace: () => consumerLogger,
      setLogLevel: (next: KafkaJS.logLevel) => {
        level = next;
        userLogger?.setLogLevel(next);
      },
    };
    return consumerLogger;
  }

  private async connect(): Promise<void> {
    const { clientId, groupId } = applyPostfix(
      this.options,
      DEFAULT_POSTFIX_SERVER,
    );
    const kafka = this.createKafka(clientId);
    const generation = ++this.generation;
    const isCurrent = () => generation === this.generation && !this.closed;
    let assigned = false;
    this.pendingFatal = false;
    this.clearRebalanceStallTimer();
    this.resetPartitions();

    const rebalanceCb = async (
      err: { code: number; message: string },
      assignment: Array<{ topic: string; partition: number }>,
      assignmentFns: RebalanceAssignmentFns,
    ) => {
      if (!isCurrent()) {
        if (err.code === CODES.ERRORS.ERR__ASSIGN_PARTITIONS) {
          assignmentFns.assign(assignment);
        } else {
          assignmentFns.unassign(assignment);
        }
        return;
      }
      if (err.code === CODES.ERRORS.ERR__REVOKE_PARTITIONS) {
        this.rebalancing = true;
        assigned = false;
        this.armRebalanceStallTimer(isCurrent);
        this.logger.log(`Rebalance: revoking ${assignment.length} partition(s), pausing consumption`);
        const lost = assignmentFns.assignmentLost?.() === true;
        const keys = assignment.map(({ topic, partition }) =>
          partitionKey(topic, partition),
        );
        if (!lost) {
          for (const key of keys) this.revokingPartitions.add(key);
          await this.commitBeforeRevoke(this.consumer, generation);
        }
        if (isCurrent()) {
          const dropped = this.releasePartitions(keys);
          if (dropped > 0) {
            this.logger.warn(
              `Rebalance: ${lost ? "assignment lost, " : ""}not committing offsets of ${dropped} revoked partition(s), their messages will be delivered again`,
            );
          }
        }
        assignmentFns.unassign(assignment);
      } else if (err.code === CODES.ERRORS.ERR__ASSIGN_PARTITIONS) {
        assigned = true;
        this.clearRebalanceStallTimer();
        const keys = assignment.map(({ topic, partition }) =>
          partitionKey(topic, partition),
        );
        this.releasePartitions(keys);
        for (const key of keys) {
          this.partitionEpochs.set(key, ++this.lastPartitionEpoch);
        }
        this.rebalancing = false;
        this.logger.log(`Rebalance: assigned ${assignment.length} partition(s), resuming consumption`);
        assignmentFns.assign(assignment);
      }
    };

    this.consumer = kafka.consumer({
      ...toConsumerRdKafkaConfig(this.options.consumerRdKafka),
      'rebalance_cb': rebalanceCb,
      kafkaJS: {
        groupId,
        ...(this.options.consumer ?? {}),
        autoCommit: false,
        logger: this.createConsumerLogger((message) => {
          try {
            if (!isCurrent()) return;
            if (this.reconnecting) {
              this.pendingFatal = true;
              return;
            }
            this.logger.error(
              `Fatal Kafka consumer error, reconnecting: ${message.slice(0, FATAL_LOG_MESSAGE_LIMIT)}`,
            );
            this.scheduleReconnect();
          } catch (err) {
            this.logger.error(
              `Failed to handle fatal consumer error: ${String(err)}`,
            );
          }
        }, this.options.consumer?.logger),
      },
    });
    this.producer = kafka.producer({
      ...toProducerRdKafkaConfig(this.options.producerRdKafka),
      ...(this.options.producer ? { kafkaJS: this.options.producer } : {}),
    });

    await this.consumer.connect();
    await this.producer.connect();
    this._status$.next(Status.CONNECTED);

    const internalClient = (this.consumer as any)._getInternalClient?.();
    if (internalClient) {
      internalClient.on('event.error', (err: { isFatal?: boolean; message?: string }) => {
        const fatal = err.isFatal || isFatalConsumerMessage(err.message);
        if (fatal && isCurrent()) {
          this.logger.error(`Fatal Kafka consumer error: ${err.message}`);
          this.scheduleReconnect();
        }
      });
      internalClient.on('event.log', (log: { fac?: string; message?: string }) => {
        if (log.fac === "FATAL" && isCurrent()) {
          this.logger.error(`Kafka consumer fatal event: ${log.message}`);
          this.scheduleReconnect();
        } else if (log.fac === 'MAXPOLL' && isCurrent()) {
          this.logger.error(`Kafka consumer stopped polling: ${log.message}`);
          this.scheduleReconnect();
        }
      });
    }

    this.commitTimer = setInterval(() => {
      if (this.pendingOffsets.size === 0 || this.rebalancing) return;
      void this.commitPendingOffsets(this.consumer, generation, true);
    }, 1000);

    const topics = [...this.messageHandlers.keys()];
    if (topics.length > 0) {
      if (this.options.autoCreateTopics !== false) {
        const topicConfig = this.options.autoCreateTopics ?? {};
        const topicsToCreate = topics.flatMap((topic) => {
          const handler = this.getHandlerByPattern(topic);
          return handler && !handler.isEventHandler
            ? [topic, `${topic}.reply`]
            : [topic];
        });
        const admin = kafka.admin();
        try {
          await admin.connect();
          await admin.createTopics({
            topics: topicsToCreate.map((topic) => ({ ...topicConfig, topic })),
          });
        } catch (err) {
          this.logger.warn('Failed to auto-create topics (they may already exist)', err);
        } finally {
          await admin.disconnect().catch(() => {});
        }
      }
      await this.consumer.subscribe({ topics });
      if (this.options.batchMode) {
        await this.consumer.run({
          ...(this.options.consumerRun ?? {}),
          eachBatch: async ({ batch, resolveOffset, heartbeat, pause, isRunning, isStale }) => {
            for (const message of batch.messages) {
              if (!isRunning() || isStale()) break;

              const ok = await this.processMessage({
                message,
                heartbeat,
                partition: batch.partition,
                topic: batch.topic,
                pause,
              });

              if (ok) {
                resolveOffset(message.offset);
              } else {
                break;
              }
            }
          },
        });
      } else {
        await this.consumer.run({
          ...(this.options.consumerRun ?? {}),
          eachMessage: async (payload) => { 
            await this.processMessage(payload);
          },
        });
      }
      if (
        !assigned &&
        this.rebalanceStallTimer === undefined &&
        this.options.consumerRdKafka?.groupProtocol !== "consumer"
      ) {
        this.armRebalanceStallTimer(isCurrent);
      }
    }
  }

  private scheduleReconnect(attempt = 1): void {
    if (attempt === 1 && this.reconnecting) return;
    this.reconnecting = true;
    this.rebalancing = false;
    this.clearRebalanceStallTimer();
    const delay = Math.min(1000 * 2 ** (attempt - 1), 30000);
    this.logger.warn(`Reconnecting in ${delay}ms (attempt ${attempt})`);
    this._status$.next(Status.DISCONNECTED);
    clearInterval(this.commitTimer);
    this.resetPartitions();

    setTimeout(async () => {
      if (this.closed) return;
      try {
        await this.disconnectClients(
          this.options.shutdownTimeoutMs ?? RECONNECT_DISCONNECT_TIMEOUT_MS,
        );
        await this.connect();
        this.reconnecting = false;
        if (this.pendingFatal && !this.closed) {
          this.pendingFatal = false;
          this.scheduleReconnect();
        }
      } catch (err) {
        this.logger.error(`Reconnect attempt ${attempt} failed`, err);
        this.scheduleReconnect(attempt + 1);
      }
    }, delay);
  }

  public async close(): Promise<void> {
    this.logger.log("Closing Kafka transport...");
    const timeoutMs = this.options.shutdownTimeoutMs;
    const deadline =
      timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const fenced = this.reconnecting;
    const generation = this.generation;
    this.closed = true;
    this.reconnecting = false;
    this.rebalancing = false;
    this.pendingFatal = false;
    this.clearRebalanceStallTimer();
    clearInterval(this.commitTimer);
    if (!fenced) {
      await this.untilDeadline(
        this.commitPendingOffsets(this.consumer, generation, false),
        deadline,
      );
      await this.untilDeadline(this.settleInFlight(generation), deadline);
      await this.untilDeadline(
        this.commitPendingOffsets(this.consumer, generation, false),
        deadline,
      );
    }
    this.resetPartitions();

    await this.disconnectClients(
      deadline === undefined ? undefined : Math.max(0, deadline - Date.now()),
    );
    this._status$.next(Status.DISCONNECTED);
  }

  private async untilDeadline(
    work: Promise<void>,
    deadline: number | undefined,
  ): Promise<void> {
    if (deadline === undefined) {
      await work;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      }),
    ]);
    clearTimeout(timer);
  }

  private async settleInFlight(generation: number): Promise<void> {
    await Promise.allSettled(
      [...this.inFlight]
        .filter((message) => message.generation === generation)
        .map((message) => message.handling),
    );
  }

  private async commitBeforeRevoke(
    consumer: KafkaJS.Consumer | undefined,
    generation: number,
  ): Promise<void> {
    if (this.reconnecting) return;
    await this.settleInFlight(generation);
    await this.commitPendingOffsets(consumer, generation, true);
  }

  private commitPendingOffsets(
    consumer: KafkaJS.Consumer | undefined,
    generation: number,
    retryOnFailure: boolean,
  ): Promise<void> {
    const commit = this.commitQueue.then(async () => {
      const source = this.pendingOffsets;
      if (!consumer || generation !== this.generation || source.size === 0) {
        return;
      }
      const offsets = [...source.values()];
      source.clear();
      try {
        await consumer.commitOffsets(offsets);
      } catch (err) {
        const restore = retryOnFailure && source === this.pendingOffsets;
        if (restore) {
          for (const offset of offsets) {
            const key = partitionKey(offset.topic, offset.partition);
            if (!source.has(key)) source.set(key, offset);
          }
        }
        this.logger.warn(
          `Failed to commit offsets of ${offsets.length} partition(s)${restore ? ", retrying on the next tick" : ""}: ${String(err)}`,
        );
      }
    });
    this.commitQueue = commit.catch((err) => {
      this.logger.error(`Offset commit failed: ${String(err)}`);
    });
    return this.commitQueue;
  }

  private releasePartitions(keys: string[]): number {
    const released = new Set(keys);
    let dropped = 0;
    for (const key of released) {
      this.partitionEpochs.delete(key);
      this.revokingPartitions.delete(key);
      if (this.pendingOffsets.delete(key)) dropped += 1;
    }
    for (const failure of this.failureCounts.keys()) {
      if (released.has(failure.slice(0, failure.lastIndexOf(":")))) {
        this.failureCounts.delete(failure);
      }
    }
    return dropped;
  }

  private resetPartitions(): void {
    this.pendingOffsets = new Map();
    this.failureCounts.clear();
    this.partitionEpochs.clear();
    this.revokingPartitions.clear();
  }

  private async disconnectClients(timeoutMs?: number): Promise<void> {
    const done = Promise.allSettled([
      this.consumer?.disconnect(),
      this.producer?.disconnect(),
    ]);
    if (timeoutMs === undefined) {
      await done;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      done.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      this.logger.warn(
        `Kafka clients did not disconnect within ${timeoutMs}ms, abandoning them`,
      );
    }
  }

  public on<
    EventKey extends string | number | symbol = string | number | symbol,
    EventCallback = (...args: unknown[]) => void,
  >(_event: EventKey, _callback: EventCallback): void {
    throw new Error(
      'Method not supported. Use "consumer" and "producer" via unwrap().',
    );
  }

  public unwrap<T = [KafkaJS.Consumer, KafkaJS.Producer]>(): T {
    if (!this.consumer || !this.producer) {
      throw new Error("Transport not initialized. Call listen() first.");
    }
    return [this.consumer, this.producer] as T;
  }

  private createKafka(clientId: string | undefined): KafkaJS.Kafka {
    const { ssl, rdKafka } = this.options;
    const sslEnabled = ssl ?? hasSslConfig(rdKafka);
    return new KafkaJS.Kafka({
      ...toGlobalRdKafkaConfig(rdKafka),
      kafkaJS: {
        brokers: this.options.brokers,
        ...(clientId && { clientId }),
        ...(sslEnabled && { ssl: true }),
        ...(this.options.sasl && { sasl: this.options.sasl }),
      },
    });
  }

  private async processMessage(
    payload: KafkaJS.EachMessagePayload,
  ): Promise<boolean> {
    const key = partitionKey(payload.topic, payload.partition);
    const epoch = this.partitionEpochs.get(key);
    if (
      this.closed ||
      epoch === undefined ||
      this.revokingPartitions.has(key)
    ) {
      return false;
    }
    const message: InFlightMessage = {
      generation: this.generation,
      handling: this.handleMessage(payload, epoch),
    };
    this.inFlight.add(message);
    try {
      return await message.handling;
    } finally {
      this.inFlight.delete(message);
    }
  }

  private async handleMessage(
    payload: KafkaJS.EachMessagePayload,
    epoch: number,
  ): Promise<boolean> {
    const generation = this.generation;
    const { topic, partition, message, pause } = payload;
    const headers = "headers" in message ? message.headers : undefined;
    const headersMap = headersToMap(headers);

    const correlationId = headersMap.get(KafkaHeaders.CORRELATION_ID);
    const replyTopic = headersMap.get(KafkaHeaders.REPLY_TOPIC);
    const handler = this.getHandlerByPattern(topic);

    if (handler?.isEventHandler || !correlationId || !replyTopic) {
      return this.handleEventMessage(
        topic,
        partition,
        message,
        headers,
        pause,
        generation,
        epoch,
      );
    } else {
      await this.handleRpcMessage(
        topic,
        partition,
        message,
        headers,
        correlationId,
        replyTopic,
        headersMap.get(KafkaHeaders.REPLY_PARTITION),
        generation,
        epoch,
      );
      return generation === this.generation;
    }
  }

  private async withHandlerTimeout<T>(
    work: Promise<T>,
    topic: string,
    partition: number,
    offset: string,
  ): Promise<T> {
    const timeoutMs = this.options.handlerTimeoutMs;
    if (!timeoutMs) return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new KafkaHandlerTimeoutError(topic, partition, offset, timeoutMs),
              ),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private getRetryOverrides(topic: string): KafkaRetryOptions | undefined {
    const handler = this.getHandlerByPattern(topic);
    return (handler as { extras?: Record<string, unknown> } | null)?.extras?.[
      KAFKA_RETRY_EXTRAS_KEY
    ] as KafkaRetryOptions | undefined;
  }

  private async handleEventMessage(
    topic: string,
    partition: number,
    message: KafkaJS.KafkaMessage,
    headers: KafkaJS.IHeaders | undefined,
    pause: () => () => void,
    generation: number,
    epoch: number,
  ): Promise<boolean> {
    const overrides = this.getRetryOverrides(topic);
    const strategy =
      overrides?.strategy ?? this.options.retryStrategy ?? { type: "fixed" as const };
    const maxRetries = overrides?.maxRetries ?? getMaxRetries(strategy);
    const key = `${topic}:${partition}:${message.offset}`;
    const failures = this.failureCounts.get(key) ?? 0;

    let nackState: NackState = null;
    let lastError: unknown = null;
    const nack = (delayMs?: number) => { nackState = delayMs ?? "auto"; };

    const ctx = new KafkaContext(message, partition, topic, headers, nack);
    const data = await this.kafkaDeserialize(topic, message.value, headers);

    try {
      await this.withHandlerTimeout(
        this.handleEvent(topic, { pattern: topic, data }, ctx),
        topic,
        partition,
        message.offset,
      );
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : JSON.stringify(err, null, 2);
      const errStack = err instanceof Error ? err.stack : undefined;
      this.logger.error(
        `Handler error on topic="${topic}" partition=${partition} offset=${message.offset}: ${errMessage}`,
        errStack,
      );
      lastError = err;
      nackState = "auto";
    }

    if (generation !== this.generation) return false;

    if (nackState === null) {
      this.failureCounts.delete(key);
      this.storeOffset(topic, partition, message.offset, epoch);
      return true;
    }

    const newFailures = failures + 1;

    if (newFailures > maxRetries) {
      await this.sendToDlq(
        topic,
        partition,
        message,
        headers,
        lastError,
        newFailures,
        overrides?.deadLetterTopic,
      );
      this.failureCounts.delete(key);
      this.storeOffset(topic, partition, message.offset, epoch);
      return true;
    }

    this.failureCounts.set(key, newFailures);
    const delayMs = nackState === "auto" ? computeRetryDelay(strategy, newFailures) : nackState;
    this.logger.warn(
      `Retrying "${topic}" in ${delayMs}ms` +
        (isFinite(maxRetries) ? ` (${newFailures}/${maxRetries})` : ""),
    );

    let resume: (() => void) | undefined;
    try {
      this.consumer?.seek({ topic, partition, offset: message.offset });
      resume = pause();
    } catch (err) {
      this.logger.warn(
        `Failed to pause "${topic}" partition=${partition} for retry: ${String(err)}`,
      );
      return false;
    }
    setTimeout(() => {
      if (this.closed || this.reconnecting || generation !== this.generation) {
        return;
      }
      try {
        resume?.();
      } catch (err) {
        this.logger.warn(
          `Failed to resume "${topic}" partition=${partition}: ${String(err)}`,
        );
      }
    }, delayMs);

    return false;
  }

  public override async handleEvent(
    pattern: string,
    packet: { pattern: string; data: unknown },
    context: KafkaContext,
  ): Promise<void> {
    const handler = this.getHandlerByPattern(pattern);
    if (!handler) {
      this.logger.error(`${NO_EVENT_HANDLER} ${pattern}`);
      return;
    }
    const result = await handler(packet.data, context);
    if (isObservable(result)) await firstValueFrom(result);
  }

  private async handleRpcMessage(
    topic: string,
    partition: number,
    message: KafkaJS.KafkaMessage,
    headers: KafkaJS.IHeaders | undefined,
    correlationId: string,
    replyTopic: string,
    replyPartition: string | undefined,
    generation: number,
    epoch: number,
  ): Promise<void> {
    const nack = () => {};
    const ctx = new KafkaContext(
      message,
      partition,
      topic,
      headers,
      nack,
    );
    const publish = (data: WritePacket) =>
      this.sendReply(data, replyTopic, replyPartition, correlationId);
    const handler = this.getHandlerByPattern(topic);

    if (!handler) {
      await publish({ err: NO_MESSAGE_HANDLER });
      this.storeOffset(topic, partition, message.offset, epoch);
      return;
    }

    try {
      const value = await this.kafkaDeserialize(topic, message.value, headers);
      const response$ = this.transformToObservable(handler(value, ctx));
      const replay$ = new ReplaySubject<unknown>();
      await this.withHandlerTimeout(
        this.combineStreamsAndThrowIfRetriable(response$, replay$),
        topic,
        partition,
        message.offset,
      );
      if (generation !== this.generation) return;
      this.send(replay$, publish);
      this.storeOffset(topic, partition, message.offset, epoch);
    } catch (err) {
      if (generation !== this.generation) return;
      this.logger.error(err);
      await publish({ err });
    }
  }

  private storeOffset(
    topic: string,
    partition: number,
    offset: string,
    epoch: number,
  ): void {
    const key = partitionKey(topic, partition);
    if (this.partitionEpochs.get(key) !== epoch) {
      this.logger.warn(
        `Not storing offset ${offset} of "${topic}" partition=${partition}: the partition was released while the message was handled, it will be delivered again`,
      );
      return;
    }
    this.pendingOffsets.set(key, {
      topic,
      partition,
      offset: String(Number(offset) + 1),
    });
  }

  private async sendToDlq(
    topic: string,
    partition: number,
    message: KafkaJS.KafkaMessage,
    headers: KafkaJS.IHeaders | undefined,
    error: unknown,
    failures: number,
    deadLetterTopicOverride?: string | false,
  ): Promise<void> {
    const dlqTopic =
      deadLetterTopicOverride === false
        ? undefined
        : (deadLetterTopicOverride ?? this.options.deadLetterTopic);
    if (!dlqTopic) {
      this.logger.warn(
        `Max retries exceeded on "${topic}", dropping message (no DLQ configured)`,
      );
      return;
    }
    try {
      const dlqHeaders: KafkaJS.IHeaders = {
        "x-dlq-original-topic": topic,
        "x-dlq-original-partition": String(partition),
        "x-dlq-original-offset": message.offset,
        "x-dlq-failures": String(failures),
        "x-dlq-error": String(error).slice(0, 500),
      };
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          if (!(k in dlqHeaders) && v) dlqHeaders[k] = v;
        }
      }
      await this.producer!.send({
        topic: dlqTopic,
        messages: [
          { key: message.key, value: message.value, headers: dlqHeaders },
        ],
      });
      this.logger.warn(
        `"${topic}" → DLQ "${dlqTopic}" after ${failures} failure(s)`,
      );
    } catch (err) {
      this.logger.error(`Failed to send to DLQ "${dlqTopic}":`, err);
    }
  }

  private async sendReply(
    message: WritePacket,
    replyTopic: string,
    replyPartition: string | undefined,
    correlationId: string,
  ): Promise<KafkaJS.RecordMetadata[]> {
    const headers: KafkaJS.IHeaders = {
      [KafkaHeaders.CORRELATION_ID]: correlationId,
    };
    if (message.err) {
      headers[KafkaHeaders.NEST_ERR] = JSON.stringify(message.err);
    }
    if (message.isDisposed) {
      headers[KafkaHeaders.NEST_IS_DISPOSED] = "1";
    }
    const msg: KafkaJS.Message = {
      value: await this.kafkaSerialize(
        replyTopic,
        message.response ?? null,
        headers,
      ),
      headers,
    };
    if (replyPartition != null) {
      msg.partition = parseInt(replyPartition, 10);
    }
    return this.producer!.send({ topic: replyTopic, messages: [msg] });
  }

  private combineStreamsAndThrowIfRetriable(
    response$: Observable<unknown>,
    replay$: ReplaySubject<unknown>,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let resolved = false;
      let sub: Subscription;
      sub = response$.subscribe({
        next: (val) => {
          replay$.next(val);
          if (!resolved) {
            resolved = true;
            resolve();
          }
        },
        error: (err) => {
          if (err instanceof KafkaRetriableException && !resolved) {
            resolved = true;
            sub.unsubscribe();
            reject(err);
          } else {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          }
          replay$.error(err);
        },
        complete: () => replay$.complete(),
      });
    });
  }

}
