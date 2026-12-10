import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';

// No users or business fixtures: the rejected handshake creates no audit or
// search traces. AppModule's sampler writes are excluded by the leak checker.
describe('Removed Socket.IO transport (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns 404 without an Engine.IO open packet for a polling handshake', async () => {
    const response = await request(app.getHttpServer()).get(
      '/socket.io/?EIO=4&transport=polling',
    );

    expect({
      status: response.status,
      openPacket: response.text.includes('0{"sid"'),
    }).toEqual({ status: 404, openPacket: false });
  });
});
