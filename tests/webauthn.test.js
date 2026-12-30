import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertDeviceCredential,
  createDeviceCredential,
  describeVerificationError,
  deviceVerificationSupported,
  platformVerifierAvailable,
} from '../src/lib/webauthn.js';

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalPublicKeyCredential = Object.getOwnPropertyDescriptor(globalThis, 'PublicKeyCredential');

function setNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true, writable: true });
}

function restoreGlobals() {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  if (originalPublicKeyCredential) Object.defineProperty(globalThis, 'PublicKeyCredential', originalPublicKeyCredential);
  else delete globalThis.PublicKeyCredential;
}

test('describeVerificationError maps WebAuthn error names', () => {
  assert.match(describeVerificationError({ name: 'NotAllowedError' }), /取消或超时/);
  assert.match(describeVerificationError({ name: 'NotSupportedError' }), /无法使用 Windows Hello/);
  assert.match(describeVerificationError({ name: 'SecurityError' }), /无法使用 Windows Hello/);
  assert.match(describeVerificationError({ name: 'InvalidStateError' }), /已失效/);
  assert.equal(describeVerificationError({ name: 'OtherError', message: 'boom' }), 'boom');
  assert.equal(describeVerificationError(null), 'Windows Hello 验证失败');
});

test('deviceVerificationSupported requires PublicKeyCredential and both credential methods', () => {
  try {
    delete globalThis.PublicKeyCredential;
    setNavigator({ credentials: { create() {}, get() {} } });
    assert.equal(deviceVerificationSupported(), false);

    globalThis.PublicKeyCredential = function PublicKeyCredential() {};
    assert.equal(deviceVerificationSupported(), true);

    setNavigator({ credentials: { create() {} } });
    assert.equal(deviceVerificationSupported(), false);

    setNavigator({});
    assert.equal(deviceVerificationSupported(), false);
  } finally {
    restoreGlobals();
  }
});

test('platformVerifierAvailable reflects the platform authenticator probe', async () => {
  try {
    delete globalThis.PublicKeyCredential;
    setNavigator({ credentials: { create() {}, get() {} } });
    assert.equal(await platformVerifierAvailable(), false);

    globalThis.PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: async () => true };
    assert.equal(await platformVerifierAvailable(), true);

    globalThis.PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: async () => false };
    assert.equal(await platformVerifierAvailable(), false);

    globalThis.PublicKeyCredential = {
      isUserVerifyingPlatformAuthenticatorAvailable: async () => {
        throw new Error('not available');
      },
    };
    assert.equal(await platformVerifierAvailable(), false);

    globalThis.PublicKeyCredential = {};
    assert.equal(await platformVerifierAvailable(), false);
  } finally {
    restoreGlobals();
  }
});

test('createDeviceCredential requests a platform credential and returns a base64url id', async () => {
  let seen = null;
  try {
    globalThis.PublicKeyCredential = function PublicKeyCredential() {};
    setNavigator({
      credentials: {
        async create(options) {
          seen = options;
          return { rawId: Uint8Array.from([1, 2, 3, 250, 255]).buffer };
        },
        get() {},
      },
    });
    const id = await createDeviceCredential();
    assert.equal(id, 'AQID-v8');
    assert.equal(seen.publicKey.rp.name, 'SubVault');
    assert.equal(seen.publicKey.authenticatorSelection.authenticatorAttachment, 'platform');
    assert.equal(seen.publicKey.authenticatorSelection.userVerification, 'required');
    assert.equal(seen.publicKey.challenge.length, 32);
    assert.equal(seen.publicKey.user.id.length, 16);
    assert.equal(seen.publicKey.attestation, 'none');
  } finally {
    restoreGlobals();
  }
});

test('createDeviceCredential rejects missing credentials or rawId', async () => {
  try {
    delete globalThis.PublicKeyCredential;
    setNavigator({});
    await assert.rejects(createDeviceCredential(), /不支持 Windows Hello/);

    globalThis.PublicKeyCredential = function PublicKeyCredential() {};
    setNavigator({ credentials: { create: async () => ({}), get() {} } });
    await assert.rejects(createDeviceCredential(), /未返回可用凭据/);
  } finally {
    restoreGlobals();
  }
});

test('assertDeviceCredential allows empty ids and verifies non-empty ones', async () => {
  let seen = null;
  try {
    assert.equal(await assertDeviceCredential(''), true);

    setNavigator({ credentials: { create() {} } });
    await assert.rejects(assertDeviceCredential('AQID'), /不支持 Windows Hello/);

    globalThis.PublicKeyCredential = function PublicKeyCredential() {};
    setNavigator({
      credentials: {
        create() {},
        async get(options) {
          seen = options;
          return {};
        },
      },
    });
    assert.equal(await assertDeviceCredential('AQID'), true);
    assert.deepEqual([...seen.publicKey.allowCredentials[0].id], [1, 2, 3]);
    assert.equal(seen.publicKey.userVerification, 'required');
  } finally {
    restoreGlobals();
  }
});
