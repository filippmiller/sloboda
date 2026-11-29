#!/usr/bin/env node
/**
 * Real PostgreSQL 17 Integration & Invariant Verification Suite (SLB-R1 / R2 / R3 PG-GATE)
 * Requires DATABASE_URL pointing to a disposable PostgreSQL database and
 * ALLOW_DESTRUCTIVE_PG_VERIFY=true. Forces TEST_NO_DB=false.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { assertSafeDisposablePgConfig, assertConnectedDisposablePg } = require('../server/utils/pgTestGuard');

const DATABASE_URL = process.env.DATABASE_URL;
const guardLabel = 'standalone PG verifier (scripts/verify-pg-core.mjs)';
const { dbName: expectedDbName } = assertSafeDisposablePgConfig(DATABASE_URL, process.env, guardLabel);
process.env.TEST_NO_DB = 'false';

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const sqlR1 = fs.readFileSync(path.join(rootDir, 'server/migrations/2026-11-26-sloboda-core.sql'), 'utf8');
const sqlR2 = fs.readFileSync(path.join(rootDir, 'server/migrations/2026-11-26-sloboda-core-r2.sql'), 'utf8');
const sqlR3 = fs.readFileSync(path.join(rootDir, 'server/migrations/2026-11-26-sloboda-core-r3.sql'), 'utf8');
const sqlRollback = fs.readFileSync(path.join(rootDir, 'server/migrations/2026-11-26-sloboda-core.rollback.sql'), 'utf8');
const sqlFallbackReadonly = fs.readFileSync(path.join(rootDir, 'server/migrations/2026-11-26-sloboda-core-r3.fallback-readonly.sql'), 'utf8');
const sqlRestoreWrites = fs.readFileSync(path.join(rootDir, 'server/migrations/2026-11-26-sloboda-core-r3.restore-writes.sql'), 'utf8');

const pool = new Pool({ connectionString: DATABASE_URL });

async function resetBaseSchema() {
    const client = await pool.connect();
    try {
        await assertConnectedDisposablePg(client, expectedDbName, guardLabel);
        await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
        await client.query(`
            CREATE TABLE users (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                name VARCHAR(200),
                password_hash VARCHAR(255),
                status VARCHAR(32) NOT NULL DEFAULT 'active',
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE admins (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                name VARCHAR(200),
                password_hash VARCHAR(255),
                role VARCHAR(32) NOT NULL DEFAULT 'super_admin',
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `);
    } finally {
        client.release();
    }
}

function signUserToken(user, secret) {
    return jwt.sign(
        { id: user.id, email: user.email, name: user.name, type: 'user' },
        secret,
        { expiresIn: '1h' }
    );
}

async function apiJson(baseUrl, urlPath, { method = 'GET', token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch (_) {
        json = { raw: text };
    }
    return { status: res.status, json };
}

async function run() {
    const db = require('../server/db');
    const coreStore = require('../server/services/coreStore');
    const { JWT_SECRET } = require('../server/utils/tokens');
    const moderationRoute = require('../server/routes/moderation');
    const votesRoute = require('../server/routes/votes');
    const rolesRoute = require('../server/routes/roles');

    coreStore.setDb(db);

    // =========================================================================
    // [0/8] SLB-R3-02: Verify connected disposable DB & guard negative controls
    // =========================================================================
    await assertConnectedDisposablePg(pool, expectedDbName, guardLabel);
    assert.throws(() => assertSafeDisposablePgConfig('', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /DATABASE_URL is required/);
    assert.throws(() => assertSafeDisposablePgConfig('postgres://u:p@localhost:5432/sloboda_test', {}), /ALLOW_DESTRUCTIVE_PG_VERIFY/);
    assert.throws(() => assertSafeDisposablePgConfig('postgres://u:p@localhost:5432/sloboda_prod', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /non-disposable/);
    assert.throws(() => assertSafeDisposablePgConfig('postgres://u:p@localhost:5432/sloboda', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /non-disposable/);
    assert.throws(() => assertSafeDisposablePgConfig(`postgres://u:p@localhost:5432/${'a'.repeat(60)}_test`, { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /63-byte/);
    assert.throws(() => assertSafeDisposablePgConfig('postgres://u:p@prod.example.com:5432/sloboda_test', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /non-local host/);
    assert.throws(() => assertSafeDisposablePgConfig('postgres://u:p@localhost:5432,127.0.0.1:5432/sloboda_test', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /multi-host|invalid/i);
    assert.throws(() => assertSafeDisposablePgConfig('postgres://u:p@/sloboda_test?host=localhost,127.0.0.1', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /multi-host/i);
    assert.throws(() => assertSafeDisposablePgConfig('postgres:///sloboda_test', { ALLOW_DESTRUCTIVE_PG_VERIFY: 'true' }), /explicit host/);
    await assert.rejects(
        () => assertConnectedDisposablePg({ query: async () => ({ rows: [{ db_name: 'other_test' }] }) }, 'sloboda_test', 'unit'),
        /does not match configured/
    );
    console.log('PASS [0/8] SLB-R3-02 shared disposable PG target guard verified (config + current_database())');

    // =========================================================================
    // [1/8] Clean Startup, Concurrent & Repeat Idempotency, Non-Pilot Seed, Teardown
    // =========================================================================
    console.log('=== [1/8] Clean Startup, Concurrent Startup, Repeat Idempotency & Empty Rollback Teardown ===');
    await resetBaseSchema();
    await Promise.all([coreStore.ensureCoreSchema(), coreStore.ensureCoreSchema()]);

    const m1 = await pool.query("SELECT code, status, actual_qty FROM construction_milestones WHERE settlement_id = 'sloboda-pilot' ORDER BY code");
    assert.equal(m1.rows.length, 5, 'Concurrent fresh startup must seed 5 pilot milestones');
    for (const row of m1.rows) {
        assert.equal(row.status, 'planned', `Initial pilot milestone ${row.code} must be planned`);
        assert.equal(Number(row.actual_qty), 0, `Initial pilot milestone ${row.code} must have actual_qty=0`);
    }
    const migs = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(
        migs.rows.map((r) => r.version),
        ['2026-11-26-sloboda-core', '2026-11-26-sloboda-core-r2', '2026-11-26-sloboda-core-r3', '2026-11-26-sloboda-core-r4']
    );

    const preflightFresh = await coreStore.getLedgerPreflightReport();
    assert.equal(preflightFresh.is_blocked, false);
    assert.equal(preflightFresh.report.financial.ok, true);

    // Repeat startup idempotency
    await coreStore.ensureCoreSchema();
    const m2 = await pool.query("SELECT COUNT(*)::int AS cnt FROM construction_milestones WHERE settlement_id = 'sloboda-pilot'");
    assert.equal(m2.rows[0].cnt, 5, 'Repeat startup must keep exactly 5 pilot milestones');

    // Non-pilot milestone independence
    await pool.query("DELETE FROM construction_milestones WHERE settlement_id = 'sloboda-pilot'");
    await pool.query(`
        INSERT INTO construction_milestones (settlement_id, code, title, category, unit, planned_qty, actual_qty, budget_kopecks, status)
        VALUES ('other-settlement', 'other_land', 'Other Land', 'land', 'га', 10, 0, 1000000, 'planned')
    `);
    await coreStore.ensureCoreSchema();
    const m3 = await pool.query("SELECT COUNT(*)::int AS cnt FROM construction_milestones WHERE settlement_id = 'sloboda-pilot'");
    assert.equal(m3.rows[0].cnt, 5, 'Non-pilot milestone must NOT suppress pilot seed');

    // Rollback refusal on populated schema
    await assert.rejects(
        () => pool.query(sqlRollback),
        /Refusing destructive rollback/,
        'Rollback MUST refuse when core tables contain rows'
    );

    // Rollback success on empty schema (including sloboda_core_gates & R3 migration cleanup)
    await pool.query('DELETE FROM construction_milestones');
    await pool.query(sqlRollback);
    const tblCheck = await pool.query("SELECT to_regclass('public.member_applications') AS app_reg, to_regclass('public.sloboda_core_gates') AS gate_reg");
    assert.equal(tblCheck.rows[0].app_reg, null, 'Empty rollback must drop core tables');
    assert.equal(tblCheck.rows[0].gate_reg, null, 'Empty rollback must drop sloboda_core_gates');
    const colCheck = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'users' AND column_name IN ('membership_status', 'membership_admitted_at', 'settlement_id')
    `);
    assert.equal(colCheck.rows.length, 0, 'Empty rollback must revert added users columns');
    const migAfterRollback = await pool.query(
        "SELECT version FROM schema_migrations WHERE version IN ('2026-11-26-sloboda-core', '2026-11-26-sloboda-core-r2', '2026-11-26-sloboda-core-r3')"
    );
    assert.equal(migAfterRollback.rows.length, 0, 'Empty rollback must remove R1/R2/R3 entries from schema_migrations');
    console.log('PASS [1/8] Concurrent startup, repeat idempotency, non-pilot seed, populated rollback refusal & empty teardown');

    // =========================================================================
    // [2/8] SLB-R2-03 & SLB-R2-04: Clean R1->R3 Upgrade + Corrupted R1 Gate + Unsupported R1 Proposals
    // =========================================================================
    console.log('=== [2/8] SLB-R2-03 & SLB-R2-04: Clean R1->R3 Upgrade, Unsupported Proposals & Integrity Gate ===');
    await resetBaseSchema();
    const adminRes = await pool.query("INSERT INTO admins (email, name, role) VALUES ('super@sloboda.land', 'Super', 'super_admin') RETURNING id");
    const adminId = adminRes.rows[0].id;
    const tempAdminRes = await pool.query("INSERT INTO admins (email, name, role) VALUES ('temp@sloboda.land', 'Temp', 'super_admin') RETURNING id");
    const tempAdminId = tempAdminRes.rows[0].id;
    const r1UserRes = await pool.query("INSERT INTO users (email, name, status) VALUES ('r1member@sloboda.land', 'R1 Member', 'active') RETURNING id");
    const r1UserId = r1UserRes.rows[0].id;

    // Apply ONLY R1 schema
    await pool.query(sqlR1);
    await pool.query("UPDATE users SET membership_status = 'accepted', settlement_id = 'sloboda-pilot' WHERE id = $1", [r1UserId]);

    // Multi-contributor clean R1 history:
    // Contrib 1: 100,000 kopecks fully paid on disputed-after-paid expense
    // Contrib 2: 200,000 kopecks -> 150,000 reserved + 50,000 available
    const r1Contrib1 = (await pool.query(`
        INSERT INTO contributions (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'general', 'R1 Donor Paid', 100000, 0, 0, 100000, 0, 'allocated', 'verified_receipt', 'r1-contrib-1', $1)
        RETURNING id
    `, [tempAdminId])).rows[0];
    const r1Contrib2 = (await pool.query(`
        INSERT INTO contributions (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'general', 'R1 Donor Reserved', 200000, 50000, 150000, 0, 0, 'partially_allocated', 'verified_receipt', 'r1-contrib-2', $1)
        RETURNING id
    `, [adminId])).rows[0];

    const r1ExpPaid = (await pool.query(`
        INSERT INTO ledger_expenses (settlement_id, purpose, title, category, amount_kopecks, status, idempotency_key, approved_by, paid_at)
        VALUES ('sloboda-pilot', 'general', 'R1 Disputed Paid', 'roads', 100000, 'disputed', 'r1-exp-1', $1, NOW())
        RETURNING id
    `, [tempAdminId])).rows[0];
    await pool.query(`
        INSERT INTO expense_allocations (expense_id, contribution_id, amount_kopecks, allocation_rule, financing_share_label, legal_right_type)
        VALUES ($1, $2, 100000, 'fifo', '1000.00 ₽ (100.0%)', 'observer_trace')
    `, [r1ExpPaid.id, r1Contrib1.id]);
    await pool.query(`
        INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
        VALUES ('pay', $1, $2, 100000, $3, 'r1 paid before dispute')
    `, [r1Contrib1.id, r1ExpPaid.id, tempAdminId]);

    const r1ExpReserved = (await pool.query(`
        INSERT INTO ledger_expenses (settlement_id, purpose, title, category, amount_kopecks, status, idempotency_key, approved_by)
        VALUES ('sloboda-pilot', 'general', 'R1 Reserved Clean', 'roads', 150000, 'reserved', 'r1-exp-2', $1)
        RETURNING id
    `, [adminId])).rows[0];
    await pool.query(`
        INSERT INTO expense_allocations (expense_id, contribution_id, amount_kopecks, allocation_rule, financing_share_label, legal_right_type)
        VALUES ($1, $2, 150000, 'fifo', '1500.00 ₽ (100.0%)', 'observer_trace')
    `, [r1ExpReserved.id, r1Contrib2.id]);
    await pool.query(`
        INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
        VALUES ('reserve', $1, $2, 150000, $3, 'r1 reserved')
    `, [r1Contrib2.id, r1ExpReserved.id, adminId]);

    // Historical R1 unsupported proposals:
    // (a) closed external proposal (R1 CHECK allows 'belenios' / 'loomio') with protocol_json & protocol_hash
    const histProtoJson = { historical: true, engine: 'belenios', tally: [7, 2] };
    const histProtoHash = crypto.createHash('sha256').update(JSON.stringify(histProtoJson)).digest('hex');
    const r1HistExt = (await pool.query(`
        INSERT INTO governance_proposals
            (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, status, protocol_json, protocol_hash, created_by, closed_at)
        VALUES ('Historical R1 External', 'council_election', 'sloboda-pilot', 'belenios', TRUE, 1, '["A","B"]'::jsonb, 'closed', $1::jsonb, $2, $3, NOW())
        RETURNING id
    `, [JSON.stringify(histProtoJson), histProtoHash, adminId])).rows[0];

    // (b) open seats_count = 3 proposal
    const r1HistMultiSeat = (await pool.query(`
        INSERT INTO governance_proposals
            (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, status, created_by, opened_at)
        VALUES ('Historical R1 Multi-Seat', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 3, '["Cand 1","Cand 2","Cand 3"]'::jsonb, 'open', $1, NOW())
        RETURNING id
    `, [adminId])).rows[0];
    await pool.query(`
        INSERT INTO governance_voter_snapshots
            (proposal_id, user_id, voter_label, can_vote_member, member_weight, can_vote_capital, capital_weight_kopecks)
        VALUES ($1, $2, 'R1 Member', TRUE, 1, FALSE, 0)
    `, [r1HistMultiSeat.id, r1UserId]);

    // Upgrade via ensureCoreSchema (applies R2 + R3 + preflight) + idempotent repeat
    await coreStore.ensureCoreSchema();
    await coreStore.ensureCoreSchema();

    const upgradedExp = await pool.query('SELECT status, financial_status, dispute_status, version FROM ledger_expenses WHERE id = $1', [r1ExpPaid.id]);
    assert.equal(upgradedExp.rows[0].status, 'disputed');
    assert.equal(upgradedExp.rows[0].financial_status, 'paid', 'R2/R3 upgrade must reconstruct financial_status=paid from postings');
    assert.equal(upgradedExp.rows[0].dispute_status, 'open');

    // Append-only trigger check: block DELETE/UPDATE, allow admin ON DELETE SET NULL
    await assert.rejects(
        () => pool.query('DELETE FROM ledger_postings WHERE expense_id = $1', [r1ExpPaid.id]),
        /append-only/
    );
    await assert.rejects(
        () => pool.query('UPDATE ledger_postings SET amount_kopecks = 1 WHERE expense_id = $1', [r1ExpPaid.id]),
        /append-only/
    );
    await pool.query('DELETE FROM admins WHERE id = $1', [tempAdminId]);
    const postAfterAdminDel = await pool.query('SELECT actor_admin_id FROM ledger_postings WHERE expense_id = $1', [r1ExpPaid.id]);
    assert.equal(postAfterAdminDel.rows[0].actor_admin_id, null, 'Deleting admin must succeed via ON DELETE SET NULL');

    // Clean preflight report & gate
    const preflightR1Up = await coreStore.getLedgerPreflightReport();
    assert.equal(preflightR1Up.report.financial.ok, true, 'Clean R1 history must pass financial integrity check');
    assert.equal(preflightR1Up.is_blocked, false, 'Clean R1 upgrade must leave sloboda_core_gates unblocked');

    // Verify historical unsupported R1 proposals disposition & immutability
    const histExtAfter = (await pool.query('SELECT authoritative_engine, protocol_json, protocol_hash, legacy_r1_unsupported, legacy_r1_disposition FROM governance_proposals WHERE id = $1', [r1HistExt.id])).rows[0];
    assert.equal(histExtAfter.legacy_r1_unsupported, true);
    assert.equal(histExtAfter.legacy_r1_disposition, 'archived_historical_r1');
    assert.equal(histExtAfter.authoritative_engine, 'belenios');
    assert.deepEqual(histExtAfter.protocol_json, histProtoJson);
    assert.equal(histExtAfter.protocol_hash, histProtoHash);

    const histSeatAfter = (await pool.query('SELECT legacy_r1_unsupported, legacy_r1_disposition FROM governance_proposals WHERE id = $1', [r1HistMultiSeat.id])).rows[0];
    assert.equal(histSeatAfter.legacy_r1_unsupported, true);
    assert.equal(histSeatAfter.legacy_r1_disposition, 'frozen_requires_operator_disposition');

    await assert.rejects(
        () => coreStore.castGovernanceBallot({ proposalId: r1HistMultiSeat.id, userId: r1UserId, chamber: 'member', optionIndex: 0 }),
        (err) => err.status === 409 && err.code === 'LEGACY_UNSUPPORTED_PROPOSAL',
        'Frozen R1 unsupported proposal must reject castGovernanceBallot with 409 LEGACY_UNSUPPORTED_PROPOSAL'
    );
    await assert.rejects(
        () => coreStore.closeProposal(r1HistMultiSeat.id),
        (err) => err.status === 409 && err.code === 'LEGACY_UNSUPPORTED_PROPOSAL',
        'Frozen R1 unsupported proposal must reject closeProposal with 409 LEGACY_UNSUPPORTED_PROPOSAL'
    );

    // Creating new external or multi-seat proposal rejected with 400
    await assert.rejects(
        () => coreStore.createProposal({
            title: 'New external blocked',
            vote_type: 'council_election',
            authoritative_engine: 'loomio',
            options: ['A', 'B'],
        }, adminId),
        (err) => err.status === 400
    );
    await assert.rejects(
        () => coreStore.createProposal({
            title: 'New multi-seat blocked',
            vote_type: 'council_election',
            authoritative_engine: 'native_named',
            secret_ballot: false,
            seats_count: 3,
            options: ['A', 'B', 'C'],
        }, adminId),
        (err) => err.status === 400
    );

    // Corrupted R1 reservation gate (SLB-R2-03):
    // Shift 10,000 kopecks from available -> reserved on r1Contrib2 (preserving row conservation, breaking allocation match)
    await pool.query(
        'UPDATE contributions SET available_kopecks = available_kopecks - 10000, reserved_kopecks = reserved_kopecks + 10000 WHERE id = $1',
        [r1Contrib2.id]
    );
    const blockedGate = await coreStore.revalidateLedgerIntegrity();
    assert.equal(blockedGate.report.financial.ok, false);
    assert.ok(blockedGate.report.financial.discrepancies.length > 0);
    assert.equal(blockedGate.is_blocked, true);

    const dbGateBlocked = await pool.query("SELECT is_blocked FROM sloboda_core_gates WHERE gate_key = 'ledger_integrity'");
    assert.equal(dbGateBlocked.rows[0].is_blocked, true);

    await assert.rejects(
        () => coreStore.recordContribution({
            settlement_id: 'sloboda-pilot',
            purpose: 'general',
            contributor_name: 'Blocked Donor',
            amount_kopecks: 10000,
            idempotency_key: 'gate-blocked-contrib',
        }, adminId),
        (err) => err.status === 503 && err.code === 'LEDGER_INTEGRITY_GATE_BLOCKED'
    );
    await assert.rejects(
        () => coreStore.createAndAllocateExpense({
            settlement_id: 'sloboda-pilot',
            purpose: 'general',
            title: 'Blocked Expense',
            category: 'equipment',
            amount_kopecks: 10000,
            idempotency_key: 'gate-blocked-exp',
        }, adminId),
        (err) => err.status === 503 && err.code === 'LEDGER_INTEGRITY_GATE_BLOCKED'
    );
    await assert.rejects(
        () => coreStore.transitionExpenseStatus(r1ExpReserved.id, 'paid', adminId, 1),
        (err) => err.status === 503 && err.code === 'LEDGER_INTEGRITY_GATE_BLOCKED'
    );

    // Documented recovery: restore corrupted contribution row and revalidate
    await pool.query(
        'UPDATE contributions SET available_kopecks = available_kopecks + 10000, reserved_kopecks = reserved_kopecks - 10000 WHERE id = $1',
        [r1Contrib2.id]
    );
    const restoredGate = await coreStore.revalidateLedgerIntegrity();
    assert.equal(restoredGate.report.financial.ok, true);
    assert.equal(restoredGate.is_blocked, false);

    // Writes resume
    const resumedContrib = await coreStore.recordContribution({
        settlement_id: 'sloboda-pilot',
        purpose: 'general',
        contributor_name: 'Resumed Donor',
        amount_kopecks: 25000,
        idempotency_key: 'gate-resumed-contrib',
    }, adminId);
    assert.equal(resumedContrib.idempotent_replay, false);

    // Also verify duplicate pay posting detection blocks gate
    await pool.query(`
        INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
        VALUES ('pay', $1, $2, 100000, $3, 'corrupted duplicate pay posting')
    `, [r1Contrib1.id, r1ExpPaid.id, adminId]);
    const dupPayGate = await coreStore.revalidateLedgerIntegrity();
    assert.equal(dupPayGate.report.financial.ok, false);
    assert.equal(dupPayGate.is_blocked, true);
    assert.ok(dupPayGate.report.financial.discrepancies.some((d) => d.type === 'duplicate_terminal_posting_per_allocation'));

    // Pre-upgrade corrupted R1 database -> ensureCoreSchema() MUST block immediately on startup
    // without manual revalidateLedgerIntegrity(), AND mark out-of-bounds abstain_option_index R1 proposals unsupported
    await resetBaseSchema();
    const preAdminId = (await pool.query("INSERT INTO admins (email, name, role) VALUES ('precorrupt@sloboda.land', 'PreCorrupt Admin', 'super_admin') RETURNING id")).rows[0].id;
    await pool.query(sqlR1);

    // (a1) Corrupted R1 reservation mismatch (reserved_kopecks=50000 with no matching allocation)
    const preVerifiedContrib = (await pool.query(`
        INSERT INTO contributions (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'general', 'PreCorrupt Verified', 100000, 50000, 50000, 0, 0, 'partially_allocated', 'verified_receipt', 'pre-corrupt-verified', $1)
        RETURNING id
    `, [preAdminId])).rows[0];

    // (a2) Pledge-funded R1 allocation (ledger_mode = 'pledge' used in expense_allocations)
    const prePledgeContrib = (await pool.query(`
        INSERT INTO contributions (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'general', 'PreCorrupt Pledge', 50000, 0, 50000, 0, 0, 'allocated', 'pledge', 'pre-corrupt-pledge', $1)
        RETURNING id
    `, [preAdminId])).rows[0];
    const prePledgeExp = (await pool.query(`
        INSERT INTO ledger_expenses (settlement_id, purpose, title, category, amount_kopecks, status, idempotency_key, approved_by)
        VALUES ('sloboda-pilot', 'general', 'PreCorrupt Pledge Expense', 'roads', 50000, 'reserved', 'pre-corrupt-pledge-exp', $1)
        RETURNING id
    `, [preAdminId])).rows[0];
    await pool.query(`
        INSERT INTO expense_allocations (expense_id, contribution_id, amount_kopecks, allocation_rule, financing_share_label, legal_right_type)
        VALUES ($1, $2, 50000, 'fifo', '500.00 ₽ (100.0%)', 'observer_trace')
    `, [prePledgeExp.id, prePledgeContrib.id]);
    await pool.query(`
        INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
        VALUES ('reserve', $1, $2, 50000, $3, 'pre-upgrade pledge reserve')
    `, [prePledgeContrib.id, prePledgeExp.id, preAdminId]);

    // (a3) Orphan pay posting (no matching expense_allocations row for (expense_id, contribution_id))
    await pool.query(`
        INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
        VALUES ('pay', $1, $2, 10000, $3, 'pre-upgrade orphan pay posting')
    `, [preVerifiedContrib.id, prePledgeExp.id, preAdminId]);

    // (b) R1 proposal with out-of-bounds abstain_option_index = 99 for a 2-option proposal
    const r1OobAbstainProp = (await pool.query(`
        INSERT INTO governance_proposals
            (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by, opened_at)
        VALUES ('R1 Out-Of-Bounds Abstain', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, '["Option A","Option B"]'::jsonb, 99, 'open', $1, NOW())
        RETURNING id
    `, [preAdminId])).rows[0];

    // Upgrade via ensureCoreSchema() ONLY (do NOT call revalidateLedgerIntegrity() manually)
    await coreStore.ensureCoreSchema();

    const preCorruptGateDb = await pool.query("SELECT is_blocked FROM sloboda_core_gates WHERE gate_key = 'ledger_integrity'");
    assert.equal(preCorruptGateDb.rows[0]?.is_blocked, true, 'ensureCoreSchema() MUST persist sloboda_core_gates.is_blocked=true for corrupted R1 DB');

    const preCorruptPreflight = await coreStore.getLedgerPreflightReport();
    assert.equal(preCorruptPreflight.is_blocked, true);
    assert.equal(preCorruptPreflight.report.financial.ok, false, 'ensureCoreSchema() preflight financial.ok MUST be false');
    const preDiscrepancies = preCorruptPreflight.report.financial.discrepancies || [];
    assert.ok(
        preDiscrepancies.some((d) => String(d.type || d.code || '').toUpperCase() === 'NON_VERIFIED_ALLOCATION_FUNDING'),
        'Preflight MUST flag NON_VERIFIED_ALLOCATION_FUNDING on pledge-funded R1 allocation'
    );
    assert.ok(
        preDiscrepancies.some((d) => String(d.type || d.code || '').toUpperCase() === 'ORPHAN_EXPENSE_POSTING'),
        'Preflight MUST flag ORPHAN_EXPENSE_POSTING on orphan R1 pay posting'
    );
    assert.ok(
        preDiscrepancies.some((d) => d.type === 'contribution_reserved_allocation_mismatch'),
        'Preflight MUST flag contribution_reserved_allocation_mismatch on corrupted R1 reservation'
    );

    await assert.rejects(
        () => coreStore.recordContribution({
            settlement_id: 'sloboda-pilot',
            purpose: 'general',
            contributor_name: 'Blocked Immediately On Startup',
            amount_kopecks: 10000,
            idempotency_key: 'pre-corrupt-blocked-write',
        }, preAdminId),
        (err) => err.status === 503 && err.code === 'LEDGER_INTEGRITY_GATE_BLOCKED',
        'Corrupted R1 upgrade MUST block ledger writes immediately on startup with 503 LEDGER_INTEGRITY_GATE_BLOCKED'
    );

    const oobPropAfter = (await pool.query(
        'SELECT legacy_r1_unsupported, legacy_r1_disposition FROM governance_proposals WHERE id = $1',
        [r1OobAbstainProp.id]
    )).rows[0];
    assert.equal(oobPropAfter.legacy_r1_unsupported, true, 'Out-of-bounds abstain_option_index=99 R1 proposal MUST be marked legacy_r1_unsupported=true');
    assert.equal(oobPropAfter.legacy_r1_disposition, 'frozen_requires_operator_disposition');
    console.log('PASS [2/8] R1->R3 upgrade, unsupported proposals (incl. OOB abstain_option_index), pre-upgrade corruption gate & recovery');

    // =========================================================================
    // [3/8] SLB-R2-05: Rollback / Fallback Read-Only Mode on Populated R3 Schema
    // =========================================================================
    console.log('=== [3/8] SLB-R2-05: Fallback Read-Only Mode & Restore Writes on Populated R3 Schema ===');
    await resetBaseSchema();
    await coreStore.ensureCoreSchema();
    const roAdminId = (await pool.query("INSERT INTO admins (email, name, role) VALUES ('ro@sloboda.land', 'RO Admin', 'super_admin') RETURNING id")).rows[0].id;
    await coreStore.recordContribution({
        settlement_id: 'sloboda-pilot',
        purpose: 'general',
        contributor_name: 'RO Donor',
        amount_kopecks: 100000,
        idempotency_key: 'ro-contrib-1',
    }, roAdminId);
    await coreStore.recordContribution({
        settlement_id: 'sloboda-pilot',
        purpose: 'general',
        contributor_name: 'RO Pledge',
        amount_kopecks: 250000,
        ledger_mode: 'pledge',
        idempotency_key: 'ro-pledge-1',
    }, roAdminId);
    const roExp = await coreStore.createAndAllocateExpense({
        settlement_id: 'sloboda-pilot',
        purpose: 'general',
        title: 'RO Reserved Expense',
        category: 'equipment',
        amount_kopecks: 40000,
        mark_paid: false,
        idempotency_key: 'ro-exp-1',
    }, roAdminId);

    // Enable fallback read-only mode
    await pool.query(sqlFallbackReadonly);

    // Reads continue to work
    const roContribs = await coreStore.listAdminContributions({ settlement_id: 'all', limit: 10, offset: 0 });
    assert.equal(roContribs.total, 2);
    const roExps = await coreStore.listAdminExpenses({ settlement_id: 'all', limit: 10, offset: 0 });
    assert.equal(roExps.total, 1);
    const roSummary = await coreStore.getAdminLedgerSummary('all');
    assert.equal(roSummary.totals.reserved.kopecks_str, '40000');

    // R1 vs R3 public summary distinction: R3 excludes pledge/legacy_import; R1's raw sum across all ledger_mode differs when pledges exist
    const roPublicSummary = await coreStore.getPublicLedgerSummary('sloboda-pilot');
    assert.equal(roPublicSummary.totals.received.kopecks_str, '100000', 'R3 public summary must include verified_receipt only');
    const rawR1AllModesRes = await pool.query(
        "SELECT COALESCE(SUM(received_kopecks), 0)::bigint::text AS raw_received FROM contributions WHERE settlement_id = 'sloboda-pilot'"
    );
    const rawR1AllModesReceived = rawR1AllModesRes.rows[0].raw_received;
    assert.equal(rawR1AllModesReceived, '350000');
    assert.notEqual(
        rawR1AllModesReceived,
        roPublicSummary.totals.received.kopecks_str,
        'R1 raw all-mode sum differs from R3 verified-only public summary when pledges exist (R1 public summary must be fenced during fallback)'
    );
    console.log(`  [3/8] R3 public summary received=${roPublicSummary.totals.received.kopecks_str} vs R1 raw all-mode sum=${rawR1AllModesReceived} (fencing required in fallback)`);

    // Simulated R1 direct writes & TRUNCATE fail with SQLSTATE 55000 (ROLLBACK_READONLY_MODE) and mutate zero rows
    await assert.rejects(
        () => pool.query("UPDATE ledger_expenses SET status = 'paid' WHERE id = $1", [roExp.expense.id]),
        (err) => err.code === '55000' && /ROLLBACK_READONLY_MODE/.test(err.message)
    );
    await assert.rejects(
        () => pool.query("INSERT INTO governance_proposals (title, vote_type, options) VALUES ('R1 Proposal Write', 'council_election', '[\"A\",\"B\"]'::jsonb)"),
        (err) => err.code === '55000' && /ROLLBACK_READONLY_MODE/.test(err.message)
    );
    await assert.rejects(
        () => pool.query('TRUNCATE TABLE ledger_expenses CASCADE'),
        (err) => err.code === '55000' && /ROLLBACK_READONLY_MODE/.test(err.message),
        'TRUNCATE TABLE ledger_expenses MUST fail with SQLSTATE 55000 ROLLBACK_READONLY_MODE'
    );
    const expCountAfterTruncate = (await pool.query('SELECT COUNT(*)::int AS cnt FROM ledger_expenses')).rows[0].cnt;
    assert.equal(expCountAfterTruncate, 1, 'Blocked TRUNCATE must leave ledger_expenses rows intact');
    const expStatusAfterRo = await pool.query('SELECT status, financial_status FROM ledger_expenses WHERE id = $1', [roExp.expense.id]);
    assert.equal(expStatusAfterRo.rows[0].status, 'reserved');
    assert.equal(expStatusAfterRo.rows[0].financial_status, 'reserved');
    const propCountAfterRo = await pool.query('SELECT COUNT(*)::int AS cnt FROM governance_proposals');
    assert.equal(propCountAfterRo.rows[0].cnt, 0);

    // Populated rollback refusal still holds
    await assert.rejects(
        () => pool.query(sqlRollback),
        /Refusing destructive rollback/
    );

    // Restore writes and verify R3 writes & financial integrity pass
    await pool.query(sqlRestoreWrites);
    const roPaid = await coreStore.transitionExpenseStatus(roExp.expense.id, 'paid', roAdminId, 1);
    assert.equal(roPaid.status, 'paid');
    const roReval = await coreStore.revalidateLedgerIntegrity();
    assert.equal(roReval.report.financial.ok, true);
    assert.equal(roReval.is_blocked, false);
    console.log('PASS [3/8] Fallback read-only mode blocks writes (55000), preserves reads, and restore-writes resumes R3 cleanly');

    // =========================================================================
    // [4/8] SLB-R2-06: Legacy Expense Idempotency (request_fingerprint IS NULL)
    // =========================================================================
    console.log('=== [4/8] SLB-R2-06: Legacy R1 Expense Idempotency (request_fingerprint IS NULL) ===');
    const legContrib = (await pool.query(`
        INSERT INTO contributions
            (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'legacy-check', 'Legacy Donor', 50000, 0, 0, 50000, 0, 'allocated', 'verified_receipt', 'leg-contrib-1', $1)
        RETURNING id
    `, [roAdminId])).rows[0];
    const legExp = (await pool.query(`
        INSERT INTO ledger_expenses
            (settlement_id, purpose, title, category, amount_kopecks, milestone_id, asset_name, asset_location, receipt_url, photo_url,
             allocation_rule, status, financial_status, dispute_status, version, idempotency_key, request_fingerprint, approved_by, paid_at)
        VALUES ('sloboda-pilot', 'legacy-check', 'Legacy Mixer', 'equipment', 50000, NULL,
                'Legacy Mixer Asset', 'Plot 1', 'https://sloboda.land/r/legacy.pdf', 'https://sloboda.land/p/legacy.jpg',
                'fifo', 'paid', 'paid', 'none', 1, 'legacy-r1-exp-1', NULL, $1, NOW())
        RETURNING id
    `, [roAdminId])).rows[0];
    await pool.query(`
        INSERT INTO expense_allocations (expense_id, contribution_id, amount_kopecks, allocation_rule, financing_share_label, legal_right_type)
        VALUES ($1, $2, 50000, 'fifo', '500.00 ₽ (100.0%)', 'observer_trace')
    `, [legExp.id, legContrib.id]);
    await pool.query(`
        INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
        VALUES ('reserve', $1, $2, 50000, $3, 'legacy reserve'),
               ('pay', $1, $2, 50000, $3, 'legacy pay')
    `, [legContrib.id, legExp.id, roAdminId]);

    const postingsBeforeLeg = (await pool.query('SELECT COUNT(*)::int AS cnt FROM ledger_postings')).rows[0].cnt;

    const legacyBaseParams = {
        settlement_id: 'sloboda-pilot',
        purpose: 'legacy-check',
        title: 'Legacy Mixer',
        category: 'equipment',
        amount_kopecks: 50000,
        asset_name: 'Legacy Mixer Asset',
        asset_location: 'Plot 1',
        receipt_url: 'https://sloboda.land/r/legacy.pdf',
        photo_url: 'https://sloboda.land/p/legacy.jpg',
        allocation_rule: 'fifo',
        mark_paid: false,
        idempotency_key: 'legacy-r1-exp-1',
    };
    const legReplay = await coreStore.createAndAllocateExpense(legacyBaseParams, roAdminId);
    assert.equal(legReplay.idempotent_replay, true);
    assert.equal(legReplay.expense.id, legExp.id);

    const legacyMismatches = [
        { ...legacyBaseParams, asset_name: 'Tampered Asset' },
        { ...legacyBaseParams, asset_location: 'Plot 99' },
        { ...legacyBaseParams, receipt_url: 'https://sloboda.land/r/other.pdf' },
        { ...legacyBaseParams, photo_url: 'https://sloboda.land/p/other.jpg' },
        { ...legacyBaseParams, mark_paid: true },
    ];
    for (const badParams of legacyMismatches) {
        await assert.rejects(
            () => coreStore.createAndAllocateExpense(badParams, roAdminId),
            (err) => err.status === 409,
            'Legacy expense replay with mutated field must reject with 409'
        );
    }
    const postingsAfterLeg = (await pool.query('SELECT COUNT(*)::int AS cnt FROM ledger_postings')).rows[0].cnt;
    assert.equal(postingsAfterLeg, postingsBeforeLeg, 'Legacy expense replays/conflicts must insert zero new postings');
    console.log('PASS [4/8] Legacy R1 expense idempotency (request_fingerprint IS NULL) exact replay & field-level 409s');

    // =========================================================================
    // [5/8] SLB-R2-07 & SLB-R2-08: Pagination & Multi-Settlement / Ledger-Mode Scope
    // =========================================================================
    console.log('=== [5/8] SLB-R2-07 & SLB-R2-08: Pagination & Multi-Settlement / Ledger-Mode Scope ===');
    await resetBaseSchema();
    await coreStore.ensureCoreSchema();
    const pgAdminId = (await pool.query("INSERT INTO admins (email, name, role) VALUES ('pag@sloboda.land', 'Pag Admin', 'super_admin') RETURNING id")).rows[0].id;

    // Seed 55 contributions across sloboda-pilot & sloboda-north with verified_receipt, pledge, legacy_import
    const seededContribIds = [];
    for (let i = 1; i <= 45; i++) {
        const settlement = i <= 25 ? 'sloboda-pilot' : 'sloboda-north';
        const c = await coreStore.recordContribution({
            settlement_id: settlement,
            purpose: 'roads',
            contributor_name: `Verified #${i}`,
            amount_kopecks: 100000,
            ledger_mode: 'verified_receipt',
            idempotency_key: `pag-c-ver-${i}`,
        }, pgAdminId);
        seededContribIds.push(c.contribution.id);
    }
    for (let i = 1; i <= 5; i++) {
        const settlement = i <= 3 ? 'sloboda-pilot' : 'sloboda-north';
        const c = await coreStore.recordContribution({
            settlement_id: settlement,
            purpose: 'roads',
            contributor_name: `Pledge #${i}`,
            amount_kopecks: 250000,
            ledger_mode: 'pledge',
            idempotency_key: `pag-c-pledge-${i}`,
        }, pgAdminId);
        seededContribIds.push(c.contribution.id);
    }
    for (let i = 1; i <= 5; i++) {
        const settlement = i <= 3 ? 'sloboda-pilot' : 'sloboda-north';
        const c = await coreStore.recordContribution({
            settlement_id: settlement,
            purpose: 'roads',
            contributor_name: `LegacyImport #${i}`,
            amount_kopecks: 300000,
            ledger_mode: 'legacy_import',
            idempotency_key: `pag-c-legacy-${i}`,
        }, pgAdminId);
        seededContribIds.push(c.contribution.id);
    }

    // Seed 55 expenses across sloboda-pilot (30) & sloboda-north (25); oldest (#1) becomes disputed
    let oldestExpenseId = null;
    for (let i = 1; i <= 55; i++) {
        const settlement = i <= 30 ? 'sloboda-pilot' : 'sloboda-north';
        const exp = await coreStore.createAndAllocateExpense({
            settlement_id: settlement,
            purpose: 'roads',
            title: `Paginated Expense #${i}`,
            category: 'roads',
            amount_kopecks: 10000,
            mark_paid: i > 1,
            idempotency_key: `pag-e-${i}`,
        }, pgAdminId);
        if (i === 1) {
            oldestExpenseId = exp.expense.id;
            await coreStore.transitionExpenseStatus(oldestExpenseId, 'disputed', pgAdminId, 1);
        }
    }

    const cPage1 = await coreStore.listAdminContributions({ settlement_id: 'all', limit: 25, offset: 0 });
    assert.equal(cPage1.total, 55);
    assert.equal(cPage1.has_more, true);
    assert.equal(cPage1.contributions.length, 25);

    const cPage3 = await coreStore.listAdminContributions({ settlement_id: 'all', limit: 25, offset: 50 });
    assert.equal(cPage3.total, 55);
    assert.equal(cPage3.has_more, false);
    assert.equal(cPage3.contributions.length, 5);
    assert.ok(cPage3.contributions.some((c) => c.id === seededContribIds[0]), 'offset=50 must reach oldest contributions');

    const ePage3 = await coreStore.listAdminExpenses({ settlement_id: 'all', limit: 25, offset: 50 });
    assert.equal(ePage3.total, 55);
    assert.equal(ePage3.has_more, false);
    const reachedOldest = ePage3.expenses.find((e) => e.id === oldestExpenseId);
    assert.ok(reachedOldest, 'offset=50 must reach oldest reserved/disputed expense');
    assert.equal(reachedOldest.status, 'disputed');

    const directOldest = await coreStore.getAdminExpenseById(oldestExpenseId);
    assert.ok(directOldest);
    assert.equal(directOldest.id, oldestExpenseId);
    assert.equal(directOldest.status, 'disputed');

    const multiSummary = await coreStore.getAdminLedgerSummary('all');
    assert.deepEqual(multiSummary.totals, multiSummary.by_ledger_mode.verified_receipt);
    assert.equal(multiSummary.totals.contributions_count, 45);
    assert.equal(multiSummary.totals.received.kopecks_str, '4500000');
    assert.equal(multiSummary.totals.reserved.kopecks_str, '10000');
    assert.equal(multiSummary.totals.paid.kopecks_str, '540000');
    assert.equal(multiSummary.by_ledger_mode.pledge.contributions_count, 5);
    assert.equal(multiSummary.by_ledger_mode.pledge.received.kopecks_str, '1250000');
    assert.equal(multiSummary.by_ledger_mode.legacy_import.contributions_count, 5);
    assert.equal(multiSummary.by_ledger_mode.legacy_import.received.kopecks_str, '1500000');
    assert.ok(multiSummary.settlements.includes('sloboda-pilot'));
    assert.ok(multiSummary.settlements.includes('sloboda-north'));
    console.log('PASS [5/8] Admin pagination (>=55 rows), direct expense lookup & multi-settlement/ledger-mode isolation');

    // =========================================================================
    // [6/8] SLB-R2-01: Real PG17 Moderation, Ban Enforcement & Atomic Audit Rollback
    // =========================================================================
    console.log('=== [6/8] SLB-R2-01: Real PG17 Moderation, Ban Enforcement & Atomic Audit Rollback ===');
    await resetBaseSchema();
    const modUsersRes = await pool.query(`
        INSERT INTO users (email, name, status)
        VALUES
            ('reg@sloboda.land', 'Regular User', 'active'),
            ('mod@sloboda.land', 'Junior Mod', 'active'),
            ('supermod@sloboda.land', 'Super Mod', 'active'),
            ('target@sloboda.land', 'Target User', 'active'),
            ('author@sloboda.land', 'Comment Author', 'active'),
            ('legacyban@sloboda.land', 'Legacy Banned', 'active')
        RETURNING id, email, name
    `);
    const [regUser, modUser, superModUser, targetUser, commentAuthor, legacyBannedUser] = modUsersRes.rows;

    // Seed legacy user_bans & moderation_actions before R3 migration to verify non-destructive legacy copy
    await pool.query(`
        CREATE TABLE user_bans (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            banned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            ban_type VARCHAR(50) NOT NULL,
            reason TEXT NOT NULL,
            banned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            expires_at TIMESTAMP,
            is_active BOOLEAN DEFAULT TRUE,
            lifted_at TIMESTAMP,
            lifted_by INTEGER
        );
        CREATE TABLE moderation_actions (
            id SERIAL PRIMARY KEY,
            moderator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            action_type VARCHAR(50) NOT NULL,
            target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            target_comment_id INTEGER,
            target_thread_id INTEGER,
            reason TEXT,
            details JSONB,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);
    await pool.query(`
        INSERT INTO user_bans (user_id, banned_by, ban_type, reason, is_active)
        VALUES ($1, $2, 'temporary', 'Legacy pre-R3 active ban', true)
    `, [legacyBannedUser.id, superModUser.id]);
    await pool.query(`
        INSERT INTO moderation_actions (moderator_id, action_type, target_user_id, reason, details)
        VALUES ($1, 'warn_user', $2, 'Legacy pre-R3 moderation action', '{"legacy":true}'::jsonb)
    `, [superModUser.id, legacyBannedUser.id]);

    await coreStore.ensureCoreSchema();
    // Re-running R3 SQL directly must remain idempotent for legacy copy
    await pool.query(sqlR3);

    const repTableReg = await pool.query("SELECT to_regclass('public.forum_reputation') AS rep_reg");
    assert.ok(repTableReg.rows[0].rep_reg, 'R3 migration via ensureCoreSchema() MUST create forum_reputation');

    const legacyBanRows = await pool.query('SELECT * FROM forum_bans WHERE user_id = $1', [legacyBannedUser.id]);
    assert.equal(legacyBanRows.rows.length, 1, 'Legacy user_bans copy must preserve active ban without duplication');
    const legacyActiveBan = await db.getActiveBan(legacyBannedUser.id);
    assert.ok(legacyActiveBan && legacyActiveBan.reason === 'Legacy pre-R3 active ban');

    const legacyModActionRows = await pool.query(
        "SELECT * FROM forum_moderation_actions WHERE target_user_id = $1 AND reason = 'Legacy pre-R3 moderation action'",
        [legacyBannedUser.id]
    );
    assert.equal(legacyModActionRows.rows.length, 1, 'Legacy moderation_actions copy must preserve action without duplication');

    // Minimal forum_comments / forum_votes tables required by votes route / db helpers (forum_reputation comes from R3 migration)
    await pool.query(`
        CREATE TABLE IF NOT EXISTS forum_comments (
            id SERIAL PRIMARY KEY,
            author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            thread_id INTEGER,
            body TEXT NOT NULL,
            is_deleted BOOLEAN DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS forum_votes (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            comment_id INTEGER NOT NULL REFERENCES forum_comments(id) ON DELETE CASCADE,
            vote_type VARCHAR(20) NOT NULL CHECK (vote_type IN ('upvote', 'downvote')),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, comment_id)
        );
    `);

    const testCommentId = (await pool.query(
        "INSERT INTO forum_comments (author_id, body) VALUES ($1, 'Forum comment for ban vote test') RETURNING id",
        [commentAuthor.id]
    )).rows[0].id;

    // Seed roles
    await pool.query(`
        INSERT INTO forum_roles (user_id, role)
        VALUES ($1, 'new_user'), ($2, 'moderator'), ($3, 'super_moderator'), ($4, 'new_user'), ($5, 'new_user')
    `, [regUser.id, modUser.id, superModUser.id, targetUser.id, commentAuthor.id]);

    const app = express();
    app.locals.db = db;
    app.use(express.json());
    app.use(cookieParser());
    moderationRoute.setDb(db);
    votesRoute.setDb(db);
    rolesRoute.setDb(db);
    app.use('/api/moderation', moderationRoute.router);
    app.use('/api/votes', votesRoute.router);
    app.use('/api/roles', rolesRoute.router);

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
        const regTok = signUserToken(regUser, JWT_SECRET);
        const modTok = signUserToken(modUser, JWT_SECRET);
        const superModTok = signUserToken(superModUser, JWT_SECRET);
        const targetTok = signUserToken(targetUser, JWT_SECRET);

        // Regular user (new_user) gets 403 on warn / ban / unban
        assert.equal((await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/warn`, {
            method: 'POST', token: regTok, body: { reason: 'Unauthorized warn', severity: 'low' },
        })).status, 403);
        assert.equal((await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST', token: regTok, body: { reason: 'Unauthorized ban', duration_hours: 1 },
        })).status, 403);
        assert.equal((await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/unban`, {
            method: 'POST', token: regTok, body: { reason: 'Unauthorized unban' },
        })).status, 403);

        // Junior moderator warns targetUser -> forum_warnings + forum_moderation_actions
        const warnRes = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/warn`, {
            method: 'POST', token: modTok, body: { reason: 'First community guideline warning', severity: 'medium' },
        });
        assert.equal(warnRes.status, 201);
        const warnRows = await pool.query('SELECT * FROM forum_warnings WHERE user_id = $1', [targetUser.id]);
        assert.equal(warnRows.rows.length, 1);
        const warnAuditRows = await pool.query(
            "SELECT * FROM forum_moderation_actions WHERE target_user_id = $1 AND action_type = 'warn_user'",
            [targetUser.id]
        );
        assert.equal(warnAuditRows.rows.length, 1);

        // Junior moderator issues temp ban
        const tempBanRes = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST', token: modTok, body: { reason: 'Cooling off temp ban', duration_hours: 24 },
        });
        assert.equal(tempBanRes.status, 201);
        assert.equal(tempBanRes.json.ban.is_active, true);
        assert.equal(tempBanRes.json.ban.ban_type, 'temporary');

        // Active temp ban blocks db.getActiveBan AND POST /api/votes (403)
        assert.ok(await db.getActiveBan(targetUser.id), 'Active temp ban must be returned by db.getActiveBan');
        const blockedVote = await apiJson(baseUrl, '/api/votes', {
            method: 'POST', token: targetTok, body: { commentId: testCommentId, voteType: 'upvote' },
        });
        assert.equal(blockedVote.status, 403);

        // Junior moderator lifts temp ban -> sets lifted_by_user_id and restores POST /api/votes access
        const liftTempRes = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/unban`, {
            method: 'POST', token: modTok, body: { reason: 'Cooldown completed' },
        });
        assert.equal(liftTempRes.status, 200);
        const liftedTempRow = (await pool.query('SELECT is_active, lifted_by_user_id, lifted_at FROM forum_bans WHERE id = $1', [tempBanRes.json.ban.id])).rows[0];
        assert.equal(liftedTempRow.is_active, false);
        assert.equal(liftedTempRow.lifted_by_user_id, modUser.id);
        assert.ok(liftedTempRow.lifted_at);

        assert.equal(await db.getActiveBan(targetUser.id), undefined, 'Lifted ban must not block db.getActiveBan');
        const restoredVote = await apiJson(baseUrl, '/api/votes', {
            method: 'POST', token: targetTok, body: { commentId: testCommentId, voteType: 'upvote' },
        });
        assert.equal(restoredVote.status, 201);

        // Expired ban does not block
        await pool.query(`
            INSERT INTO forum_bans (user_id, banned_by, ban_type, reason, expires_at, is_active)
            VALUES ($1, $2, 'temporary', 'Already expired ban', NOW() - INTERVAL '2 hours', true)
        `, [targetUser.id, modUser.id]);
        assert.equal(await db.getActiveBan(targetUser.id), undefined, 'Expired ban must NOT block db.getActiveBan');
        const voteWithExpiredBan = await apiJson(baseUrl, '/api/votes', {
            method: 'POST', token: targetTok, body: { commentId: testCommentId, voteType: 'downvote' },
        });
        assert.equal(voteWithExpiredBan.status, 200);

        // Copied legacy moderation_actions row is visible via GET /api/moderation/actions
        const modActionsRes = await apiJson(baseUrl, '/api/moderation/actions', {
            method: 'GET', token: superModTok,
        });
        assert.equal(modActionsRes.status, 200);
        assert.ok(
            Array.isArray(modActionsRes.json?.actions)
            && modActionsRes.json.actions.some((a) => a.reason === 'Legacy pre-R3 moderation action'),
            'Copied legacy moderation_actions row must be visible via GET /api/moderation/actions'
        );

        // Ban with past expiresAt -> 400
        const pastExpiresBan = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST',
            token: modTok,
            body: {
                reason: 'Invalid past expiresAt timestamp',
                expiresAt: new Date(Date.now() - 3600 * 1000).toISOString(),
            },
        });
        assert.equal(pastExpiresBan.status, 400, 'Ban with past expiresAt MUST return 400');

        // Junior moderator CANNOT issue 40-day ban (403)
        const fortyDayModBan = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST',
            token: modTok,
            body: {
                reason: 'Exceeds junior moderator temp ban cap',
                duration_hours: 40 * 24,
            },
        });
        assert.equal(fortyDayModBan.status, 403, 'Junior moderator 40-day ban MUST return 403');

        // Junior moderator CANNOT issue permanent ban (403)
        const modPermBan = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST', token: modTok, body: { reason: 'Permanent ban attempt by mod' },
        });
        assert.equal(modPermBan.status, 403);

        // super_moderator issues permanent ban -> moderator CANNOT lift it (403) -> super_moderator lifts it (200)
        const superPermBan = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST', token: superModTok, body: { reason: 'Severe persistent abuse' },
        });
        assert.equal(superPermBan.status, 201);
        assert.equal(superPermBan.json.ban.ban_type, 'permanent');
        assert.equal(superPermBan.json.ban.expires_at, null);

        const modLiftPerm = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/unban`, {
            method: 'POST', token: modTok, body: { reason: 'Mod cannot lift perm ban' },
        });
        assert.equal(modLiftPerm.status, 403);

        const superLiftPerm = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/unban`, {
            method: 'POST', token: superModTok, body: { reason: 'Appeal accepted by super_moderator' },
        });
        assert.equal(superLiftPerm.status, 200);
        const liftedPermRow = (await pool.query('SELECT is_active, lifted_by_user_id FROM forum_bans WHERE id = $1', [superPermBan.json.ban.id])).rows[0];
        assert.equal(liftedPermRow.is_active, false);
        assert.equal(liftedPermRow.lifted_by_user_id, superModUser.id);

        // Atomic audit rollback: trigger failure on forum_moderation_actions rolls back forum_bans insert
        await pool.query(`
            CREATE OR REPLACE FUNCTION test_fail_audit_insert()
            RETURNS TRIGGER AS $$
            BEGIN
                RAISE EXCEPTION 'Simulated audit log write failure';
            END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER trg_test_fail_audit_insert
                BEFORE INSERT ON forum_moderation_actions
                FOR EACH ROW EXECUTE FUNCTION test_fail_audit_insert();
        `);
        const bansBeforeRollback = (await pool.query('SELECT COUNT(*)::int AS cnt FROM forum_bans')).rows[0].cnt;
        const failedAuditBan = await apiJson(baseUrl, `/api/moderation/users/${targetUser.id}/ban`, {
            method: 'POST', token: superModTok, body: { reason: 'Must rollback ban row when audit fails', duration_hours: 12 },
        });
        assert.equal(failedAuditBan.status, 500);
        const bansAfterRollback = (await pool.query('SELECT COUNT(*)::int AS cnt FROM forum_bans')).rows[0].cnt;
        assert.equal(bansAfterRollback, bansBeforeRollback, 'Audit insert failure MUST atomically roll back forum_bans insert');

        await pool.query(`
            DROP TRIGGER IF EXISTS trg_test_fail_audit_insert ON forum_moderation_actions;
            DROP FUNCTION IF EXISTS test_fail_audit_insert();
        `);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('PASS [6/8] Real PG17 moderation RBAC, ban enforcement, expired ban bypass, legacy copy & atomic audit rollback');

    // =========================================================================
    // [7/8] Core R1/R2 PG Invariants: Expense Matrix, Governance (incl. Membership Suspension), Applications Race & Portfolio Version
    // =========================================================================
    console.log('=== [7/8] Core PG Invariants: Expense Matrix, Governance Membership Suspension & Applications Concurrency ===');
    await resetBaseSchema();
    await coreStore.ensureCoreSchema();
    const aRes = await pool.query("INSERT INTO admins (email, name, role) VALUES ('fin@sloboda.land', 'Fin', 'super_admin') RETURNING id");
    const finAdminId = aRes.rows[0].id;
    const uRes = await pool.query(`
        INSERT INTO users (email, name, status, membership_status, settlement_id)
        VALUES ('u1@sloboda.land', 'User One', 'active', 'accepted', 'sloboda-pilot'),
               ('u2@sloboda.land', 'User Two', 'active', 'accepted', 'sloboda-pilot'),
               ('u_memsusp@sloboda.land', 'Membership Suspended User', 'active', 'accepted', 'sloboda-pilot')
        RETURNING id
    `);
    const u1 = uRes.rows[0].id;
    const u2 = uRes.rows[1].id;
    const uMemSusp = uRes.rows[2].id;

    // Cross-settlement milestone
    const otherMs = await pool.query(`
        INSERT INTO construction_milestones (settlement_id, code, title, category, unit, planned_qty, actual_qty, budget_kopecks, status)
        VALUES ('other-settlement', 'other_road', 'Other Road', 'roads', 'км', 5, 0, 500000, 'planned')
        RETURNING id
    `);
    const pilotMs = await pool.query("SELECT id FROM construction_milestones WHERE settlement_id = 'sloboda-pilot' AND code = 'EARTHWORKS_PITS'");

    // Record 10,000 RUB contribution (1,000,000 kopecks)
    const c1 = await coreStore.recordContribution({
        user_id: u1,
        settlement_id: 'sloboda-pilot',
        purpose: 'roads',
        contributor_name: 'User One',
        amount_kopecks: 1000000,
        legal_right_type: 'cooperative_share',
        share_class: 'A',
        idempotency_key: 'pg-contrib-1',
    }, finAdminId);
    assert.equal(c1.idempotent_replay, false);

    await assert.rejects(
        () => coreStore.recordContribution({
            user_id: u1,
            settlement_id: 'sloboda-pilot',
            purpose: 'general',
            contributor_name: 'User One',
            amount_kopecks: 1000000,
            legal_right_type: 'cooperative_share',
            share_class: 'A',
            idempotency_key: 'pg-contrib-1',
        }, finAdminId),
        (err) => err.status === 409
    );

    await assert.rejects(
        () => coreStore.createAndAllocateExpense({
            settlement_id: 'sloboda-pilot',
            purpose: 'roads',
            milestone_id: otherMs.rows[0].id,
            title: 'Cross settlement bad expense',
            category: 'roads',
            amount_kopecks: 100000,
            idempotency_key: 'pg-exp-cross-ms',
        }, finAdminId),
        (err) => err.status === 400
    );

    const expA = await coreStore.createAndAllocateExpense({
        settlement_id: 'sloboda-pilot',
        purpose: 'roads',
        milestone_id: pilotMs.rows[0].id,
        title: 'Road Phase A',
        category: 'roads',
        amount_kopecks: 400000,
        idempotency_key: 'pg-exp-a',
    }, finAdminId);
    const expB = await coreStore.createAndAllocateExpense({
        settlement_id: 'sloboda-pilot',
        purpose: 'roads',
        milestone_id: pilotMs.rows[0].id,
        title: 'Road Phase B',
        category: 'roads',
        amount_kopecks: 400000,
        idempotency_key: 'pg-exp-b',
    }, finAdminId);

    await coreStore.transitionExpenseStatus(expA.expense.id, 'paid', finAdminId, 1);
    await coreStore.transitionExpenseStatus(expA.expense.id, 'disputed', finAdminId, 2);
    await assert.rejects(
        () => coreStore.transitionExpenseStatus(expA.expense.id, 'cancelled', finAdminId, 3),
        (err) => err.status === 409
    );
    await coreStore.transitionExpenseStatus(expA.expense.id, 'paid', finAdminId, 3);

    const balAfterA = await pool.query('SELECT available_kopecks, reserved_kopecks, paid_kopecks FROM contributions WHERE id = $1', [c1.contribution.id]);
    assert.equal(balAfterA.rows[0].available_kopecks, '200000');
    assert.equal(balAfterA.rows[0].reserved_kopecks, '400000', 'Expense B reserve must remain intact at 4000 RUB');
    assert.equal(balAfterA.rows[0].paid_kopecks, '400000', 'Expense A must NOT be double-paid');

    const payPostingsA = await pool.query("SELECT COUNT(*)::int AS cnt FROM ledger_postings WHERE expense_id = $1 AND posting_type = 'pay'", [expA.expense.id]);
    assert.equal(payPostingsA.rows[0].cnt, 1, 'Exactly one pay posting for Expense A');

    await coreStore.transitionExpenseStatus(expB.expense.id, 'disputed', finAdminId, 1);
    await coreStore.transitionExpenseStatus(expB.expense.id, 'reserved', finAdminId, 2);
    await coreStore.transitionExpenseStatus(expB.expense.id, 'disputed', finAdminId, 3);
    await coreStore.transitionExpenseStatus(expB.expense.id, 'cancelled', finAdminId, 4);
    await coreStore.transitionExpenseStatus(expB.expense.id, 'disputed', finAdminId, 5);
    await assert.rejects(
        () => coreStore.transitionExpenseStatus(expB.expense.id, 'paid', finAdminId, 6),
        (err) => err.status === 409
    );
    await coreStore.transitionExpenseStatus(expB.expense.id, 'cancelled', finAdminId, 6);

    const balAfterB = await pool.query('SELECT available_kopecks, reserved_kopecks, paid_kopecks FROM contributions WHERE id = $1', [c1.contribution.id]);
    assert.equal(balAfterB.rows[0].available_kopecks, '600000');
    assert.equal(balAfterB.rows[0].reserved_kopecks, '0');
    assert.equal(balAfterB.rows[0].paid_kopecks, '400000');

    const concResults = await Promise.all(
        Array.from({ length: 5 }, () =>
            coreStore.createAndAllocateExpense({
                settlement_id: 'sloboda-pilot',
                purpose: 'roads',
                milestone_id: pilotMs.rows[0].id,
                title: 'Concurrent Road Final',
                category: 'roads',
                amount_kopecks: 600000,
                mark_paid: true,
                idempotency_key: 'pg-exp-concurrent-1',
            }, finAdminId)
        )
    );
    assert.equal(concResults.filter((r) => !r.idempotent_replay).length, 1);
    assert.equal(concResults.filter((r) => r.idempotent_replay).length, 4);

    // Governance: account suspension (u2) + membership_status suspension (uMemSusp) + active voter (u1)
    const prop = await coreStore.createProposal({
        title: 'Council Secret Election PG',
        vote_type: 'council_election',
        authoritative_engine: 'native_secret',
        secret_ballot: true,
        seats_count: 1,
        quorum_members_pct: 30,
        options: ['Candidate A', 'Candidate B'],
    }, finAdminId);
    const opened = await coreStore.openProposal(prop.id);
    assert.equal(opened.snapshot_count, 3, 'All 3 accepted active members must be in initial snapshot');

    // Account-level suspension AFTER snapshot
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [u2]);
    await assert.rejects(
        () => coreStore.castGovernanceBallot({ proposalId: prop.id, userId: u2, chamber: 'member', optionIndex: 0 }),
        (err) => err.status === 403,
        'Account-level suspended user MUST be blocked from voting after snapshot'
    );
    const u2Receipt = await pool.query('SELECT COUNT(*)::int AS cnt FROM governance_voter_receipts WHERE proposal_id = $1 AND user_id = $2', [prop.id, u2]);
    assert.equal(u2Receipt.rows[0].cnt, 0);

    // Membership-level suspension (users.status remains 'active', membership_status = 'suspended') AFTER snapshot
    await pool.query("UPDATE users SET membership_status = 'suspended' WHERE id = $1", [uMemSusp]);
    await assert.rejects(
        () => coreStore.castGovernanceBallot({ proposalId: prop.id, userId: uMemSusp, chamber: 'member', optionIndex: 0 }),
        (err) => err.status === 403,
        'Membership-suspended user (even with status=active) MUST be blocked from voting after snapshot'
    );
    const memSuspReceipt = await pool.query('SELECT COUNT(*)::int AS cnt FROM governance_voter_receipts WHERE proposal_id = $1 AND user_id = $2', [prop.id, uMemSusp]);
    assert.equal(memSuspReceipt.rows[0].cnt, 0);

    // Active member votes with frozen weight 1 and proposal closes
    const u1Vote = await coreStore.castGovernanceBallot({ proposalId: prop.id, userId: u1, chamber: 'member', optionIndex: 0 });
    assert.equal(u1Vote.weight_applied, '1');
    const closed = await coreStore.closeProposal(prop.id);
    assert.equal(closed.outcome.adopted, true);
    assert.equal(closed.outcome.mandate_auto_issued, false);
    assert.equal(closed.outcome.majority_rule, 'strict_majority_of_non_abstain_cast_weight');

    const listedForU1 = await coreStore.listProposals(u1);
    const closedRow = listedForU1.find((p) => p.id === prop.id);
    assert.ok(closedRow && closedRow.my_eligibility && closedRow.my_eligibility.can_vote_member === true, 'Closed proposal must expose historical my_eligibility on PG');

    // Applications: concurrent createApplication + claimGuestApplication race, portfolio version bump, revision & terminal accepted
    const u3Res = await pool.query("INSERT INTO users (email, name, status, membership_status, settlement_id) VALUES ('u3@sloboda.land', 'Applicant Three', 'active', 'observer', 'sloboda-pilot') RETURNING id");
    const u3 = u3Res.rows[0].id;

    const appAttempts = await Promise.allSettled([
        coreStore.createApplication({ user_id: u3, full_name: 'Applicant Three', email: 'u3@sloboda.land', skills: 'Carpentry' }),
        coreStore.createApplication({ user_id: u3, full_name: 'Applicant Three', email: 'u3@sloboda.land', skills: 'Carpentry' }),
    ]);
    assert.equal(appAttempts.filter((r) => r.status === 'fulfilled').length, 1);
    const appRej = appAttempts.filter((r) => r.status === 'rejected');
    assert.equal(appRej.length, 1);
    assert.equal(appRej[0].reason.status, 409);
    const okApp = appAttempts.find((r) => r.status === 'fulfilled').value;
    const appId = okApp.application.id;
    assert.equal(okApp.application.claim_token_hash, undefined, 'Must never leak claim_token_hash');

    // Guest app claim by u3 (who already has active app) -> 409 and token NOT consumed
    const guestApp = await coreStore.createApplication({ full_name: 'Guest', email: 'guest@sloboda.land', skills: 'Solar' });
    await assert.rejects(
        () => coreStore.claimGuestApplication(u3, guestApp.claim_token),
        (err) => err.status === 409
    );
    const tokenCheck = await pool.query('SELECT claim_token_used_at FROM member_applications WHERE id = $1', [guestApp.application.id]);
    assert.equal(tokenCheck.rows[0].claim_token_used_at, null, 'Failed claim MUST NOT consume guest token');

    // Concurrent createApplication + claimGuestApplication for the same fresh user
    const uRace = (await pool.query("INSERT INTO users (email, name, status, membership_status, settlement_id) VALUES ('urace@sloboda.land', 'Race User', 'active', 'observer', 'sloboda-pilot') RETURNING id")).rows[0].id;
    const uBackup = (await pool.query("INSERT INTO users (email, name, status, membership_status, settlement_id) VALUES ('ubackup@sloboda.land', 'Backup Claimer', 'active', 'observer', 'sloboda-pilot') RETURNING id")).rows[0].id;
    const guestRace = await coreStore.createApplication({ full_name: 'Guest Race', email: 'guest-race@sloboda.land', skills: 'Plumbing' });
    const [createRaceRes, claimRaceRes] = await Promise.allSettled([
        coreStore.createApplication({ user_id: uRace, full_name: 'Race User', email: 'urace@sloboda.land', skills: 'Carpentry' }),
        coreStore.claimGuestApplication(uRace, guestRace.claim_token),
    ]);
    assert.equal(
        [createRaceRes, claimRaceRes].filter((r) => r.status === 'fulfilled').length,
        1,
        'Concurrent createApplication + claimGuestApplication must allow exactly 1 winner'
    );
    const raceLoser = [createRaceRes, claimRaceRes].find((r) => r.status === 'rejected');
    assert.equal(raceLoser.reason.status, 409);
    const uRaceActiveCnt = (await pool.query(
        "SELECT COUNT(*)::int AS cnt FROM member_applications WHERE user_id = $1 AND status IN ('pending', 'in_review', 'revision_requested', 'accepted')",
        [uRace]
    )).rows[0].cnt;
    assert.equal(uRaceActiveCnt, 1, 'User must have exactly 1 active application after race');
    if (claimRaceRes.status === 'rejected') {
        const gRow = (await pool.query('SELECT user_id, claim_token_used_at FROM member_applications WHERE id = $1', [guestRace.application.id])).rows[0];
        assert.equal(gRow.user_id, null, 'Losing claim must leave user_id NULL');
        assert.equal(gRow.claim_token_used_at, null, 'Losing claim must NOT consume claim_token');
        const backupClaim = await coreStore.claimGuestApplication(uBackup, guestRace.claim_token);
        assert.equal(backupClaim.user_id, uBackup, 'Unconsumed token must remain claimable by another user');
    }

    // Mandatory expected_version -> 400 when omitted
    await assert.rejects(
        () => coreStore.reviewApplication({ applicationId: appId, status: 'in_review', reviewerId: finAdminId }),
        (err) => err.status === 400
    );

    // Request revision (version 1 -> 2), addPortfolioItem bumps version (2 -> 3), stale resubmit (expectedVersion: 2) -> 409
    await coreStore.reviewApplication({ applicationId: appId, status: 'revision_requested', reviewNote: 'Add portfolio link', expectedVersion: 1, reviewerId: finAdminId });
    const portAdded = await coreStore.addPortfolioItem(u3, { title: 'Timber Framing Blueprint', summary: 'Full load calc' });
    assert.equal(portAdded.application_version, 3, 'addPortfolioItem must increment application version');

    await assert.rejects(
        () => coreStore.resubmitApplication({
            userId: u3,
            applicationId: appId,
            skills: 'Carpentry + Timber Framing',
            motivation: 'Stale resubmit attempt',
            expectedVersion: 2,
        }),
        (err) => err.status === 409,
        'Resubmitting with pre-portfolio expectedVersion must fail with 409'
    );

    const resubmitted = await coreStore.resubmitApplication({
        userId: u3,
        applicationId: appId,
        skills: 'Carpentry + Timber Framing',
        motivation: 'Updated motivation',
        expectedVersion: 3,
    });
    assert.equal(resubmitted.status, 'pending');
    assert.equal(resubmitted.version, 4);

    await coreStore.reviewApplication({ applicationId: appId, status: 'accepted', reviewNote: 'Welcome!', expectedVersion: 4, reviewerId: finAdminId });
    await assert.rejects(
        () => coreStore.reviewApplication({ applicationId: appId, status: 'rejected', reviewNote: 'Undo', expectedVersion: 5, reviewerId: finAdminId }),
        (err) => err.status === 409,
        'Accepted application must be terminal'
    );
    console.log('PASS [7/8] Expense matrix, membership suspension, concurrent app/claim race, portfolio version bump & terminal accepted');

    // =========================================================================
    // [R4] SLB-R3-01, SLB-R3-03, SLB-R3-04: Pre-DDL Preflight, Governance Parity, R3->R4 & Legacy Contribution/Expense Replay
    // =========================================================================
    console.log('=== [R4] SLB-R3-01 / SLB-R3-03 / SLB-R3-04 Verification ===');

    function runPreflightCli() {
        try {
            const stdout = execFileSync(process.execPath, [path.join(rootDir, 'scripts/preflight-sloboda-core.mjs')], {
                cwd: rootDir,
                env: { ...process.env, DATABASE_URL },
                encoding: 'utf8',
            });
            return { exitCode: 0, json: JSON.parse(stdout) };
        } catch (err) {
            return {
                exitCode: err.status ?? 1,
                json: err.stdout ? JSON.parse(err.stdout.toString()) : null,
            };
        }
    }

    // SLB-R3-03 (a): Clean base schema -> NOT_INSTALLED, exit 0, zero DB mutations
    await resetBaseSchema();
    const tablesBeforeClean = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name")).rows.map((r) => r.table_name);
    const cleanCli = runPreflightCli();
    assert.equal(cleanCli.exitCode, 0, 'Pre-DDL preflight on clean base schema must exit 0');
    assert.equal(cleanCli.json.schema.schema_state, 'NOT_INSTALLED');
    assert.equal(cleanCli.json.financial.ok, true);
    assert.equal(cleanCli.json.financial.skipped_reason, 'core_schema_not_installed');
    const tablesAfterClean = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name")).rows.map((r) => r.table_name);
    assert.deepEqual(tablesAfterClean, tablesBeforeClean, 'Pre-DDL preflight must not mutate DB');

    // SLB-R3-03 (b): Partial schema (only contributions table) -> PARTIAL_OR_INCONSISTENT, exit 2
    await pool.query('CREATE TABLE public.contributions (id SERIAL PRIMARY KEY)');
    const partialCli1 = runPreflightCli();
    assert.equal(partialCli1.exitCode, 2, 'Partial core schema must fail-closed with exit 2');
    assert.equal(partialCli1.json.schema.schema_state, 'PARTIAL_OR_INCONSISTENT');
    assert.equal(partialCli1.json.financial.ok, false);
    assert.ok(partialCli1.json.schema.missing_tables.includes('ledger_expenses'));

    // SLB-R3-04 + SLB-R3-03 (c): Pre-DDL governance inventory on R1 with OOB abstain, non-array options, JSON null, closed seats=3, and valid boundary indices 0 & 1
    await resetBaseSchema();
    const r4AdminId = (await pool.query("INSERT INTO admins (email, name, role) VALUES ('r4@sloboda.land', 'R4 Admin', 'super_admin') RETURNING id")).rows[0].id;
    await pool.query(sqlR1);

    const pOob = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 OOB Abstain 99', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, '["A","B"]'::jsonb, 99, 'open', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;
    const pNonArr = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 Non-Array Options', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, '{}'::jsonb, 0, 'open', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;
    const pNonArrNoAbstain = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 Non-Array Options No Abstain', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, '{}'::jsonb, NULL, 'open', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;
    const pJsonNull = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 JSON Null Options', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, 'null'::jsonb, 0, 'open', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;
    const pClosedSeats = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 Closed Seats 3', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 3, '["A","B"]'::jsonb, NULL, 'closed', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;
    const pValid0 = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 Valid Boundary 0', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, '["A","B"]'::jsonb, 0, 'open', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;
    const pValid1 = (await pool.query(`
        INSERT INTO governance_proposals (title, vote_type, settlement_id, authoritative_engine, secret_ballot, seats_count, options, abstain_option_index, status, created_by)
        VALUES ('R4 Valid Boundary 1', 'council_election', 'sloboda-pilot', 'native_secret', TRUE, 1, '["A","B"]'::jsonb, 1, 'open', $1) RETURNING id
    `, [r4AdminId])).rows[0].id;

    // Seed R1 legacy contribution & expense (request_fingerprint IS NULL) BEFORE upgrade
    const r1LegContrib = (await pool.query(`
        INSERT INTO contributions
            (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'r4-replay', 'R1 Contrib Donor', 120000, 120000, 0, 0, 0, 'unallocated', 'verified_receipt', 'r1 contrib 1', $1)
        RETURNING *
    `, [r4AdminId])).rows[0];
    await pool.query(
        `INSERT INTO ledger_postings (posting_type, contribution_id, amount_kopecks, actor_admin_id, note) VALUES ('receipt', $1, 120000, $2, 'R1 receipt')`,
        [r1LegContrib.id, r4AdminId]
    );

    const preDdlR1Cli = runPreflightCli();
    assert.equal(preDdlR1Cli.exitCode, 0, 'Healthy R1 pre-DDL preflight must exit 0');
    assert.equal(preDdlR1Cli.json.schema.schema_state, 'INSTALLED_R1');
    const preIds = preDdlR1Cli.json.governance.unsupported_proposals.map((p) => p.id).sort((a, b) => a - b);
    const expectedUnsupportedIds = [pOob, pNonArr, pNonArrNoAbstain, pJsonNull, pClosedSeats].sort((a, b) => a - b);
    assert.deepEqual(preIds, expectedUnsupportedIds, 'Pre-DDL governance inventory must flag exact unsupported IDs and NOT valid boundary 0/1');
    assert.ok(!preIds.includes(pValid0) && !preIds.includes(pValid1), 'Valid boundary indices 0 and 1 must NOT be flagged');

    // Run complete R1 -> R2 -> R3 -> R4 upgrade (must NOT throw on non-array / JSON null options!)
    await coreStore.ensureCoreSchema();
    const postDdlProps = (await pool.query(
        'SELECT id, legacy_r1_unsupported, legacy_r1_disposition FROM public.governance_proposals ORDER BY id ASC'
    )).rows;
    const postFlagged = postDdlProps.filter((r) => r.legacy_r1_unsupported).map((r) => Number(r.id)).sort((a, b) => a - b);
    assert.deepEqual(postFlagged, expectedUnsupportedIds, 'Post-upgrade legacy_r1_unsupported IDs must match pre-DDL inventory 1-to-1');
    for (const preItem of preDdlR1Cli.json.governance.unsupported_proposals) {
        const postRow = postDdlProps.find((r) => Number(r.id) === preItem.id);
        assert.equal(postRow.legacy_r1_disposition, preItem.legacy_r1_disposition, `Disposition mismatch for proposal ${preItem.id}`);
    }

    // Verify already-applied R3 DB (with legacy unsafe R3 constraint and unflagged malformed options with NULL abstain) upgrades cleanly to R4
    await pool.query("DELETE FROM public.schema_migrations WHERE version = '2026-11-26-sloboda-core-r4'");
    await pool.query('ALTER TABLE public.governance_proposals DROP CONSTRAINT IF EXISTS chk_governance_proposals_abstain_index');
    await pool.query(`
        ALTER TABLE public.governance_proposals
        ADD CONSTRAINT chk_governance_proposals_abstain_index
        CHECK (legacy_r1_unsupported = TRUE OR abstain_option_index IS NULL OR (abstain_option_index >= 0 AND jsonb_typeof(options) = 'array' AND abstain_option_index < jsonb_array_length(options)))
    `);
    await pool.query(
        'UPDATE public.governance_proposals SET legacy_r1_unsupported = FALSE, legacy_r1_disposition = NULL WHERE id = $1',
        [pNonArrNoAbstain]
    );
    const r3Cli = runPreflightCli();
    assert.equal(r3Cli.exitCode, 0);
    assert.equal(r3Cli.json.schema.schema_state, 'INSTALLED_R3');
    await coreStore.ensureCoreSchema();
    const r4Cli = runPreflightCli();
    assert.equal(r4Cli.exitCode, 0);
    assert.equal(r4Cli.json.schema.schema_state, 'INSTALLED_R4');
    const reflaggedRow = (await pool.query(
        'SELECT legacy_r1_unsupported, legacy_r1_disposition FROM public.governance_proposals WHERE id = $1',
        [pNonArrNoAbstain]
    )).rows[0];
    assert.equal(reflaggedRow.legacy_r1_unsupported, true, 'R3->R4 upgrade must flag previously unflagged non-array proposal with NULL abstain');
    assert.equal(reflaggedRow.legacy_r1_disposition, 'frozen_requires_operator_disposition');

    // Verify malformed options are safely serialized as [] on read path,
    // and object elements inside an options array are stringified without shifting indices.
    const objElemProp = (await pool.query(`
        INSERT INTO public.governance_proposals
            (title, vote_type, scope_level, settlement_id, authoritative_engine, secret_ballot, seats_count, options, status, quorum_members_pct, quorum_capital_pct)
        VALUES ('Object Element Option Regression', 'council_election', 'local', 'sloboda-pilot', 'native_named', FALSE, 1, '[{"label":"ObjOpt"},"PlainOpt"]'::jsonb, 'draft', 50, 50)
        RETURNING id
    `)).rows[0];
    const readProps = await coreStore.listProposals(null);
    for (const rp of readProps) {
        assert.ok(Array.isArray(rp.options), `Proposal ${rp.id} options must be serialized as array`);
    }
    const readObjProp = readProps.find((p) => Number(p.id) === Number(objElemProp.id));
    assert.ok(readObjProp, 'Object-element proposal must be returned by listProposals');
    assert.deepEqual(readObjProp.options, ['{"label":"ObjOpt"}', 'PlainOpt'], 'Non-string options elements must be stringified preserving ballot indices');

    // =========================================================================
    // [R5 / SLB-R4-01] Complete PG17 Negative & Positive Schema Drift Matrix
    // Each drift runs on an independent healthy R4 fixture preserving migration markers.
    // =========================================================================
    console.log('=== [R5 / SLB-R4-01] PG17 Semantic Schema Preflight Matrix ===');
    const setupHealthyR4Fixture = async () => {
        await resetBaseSchema();
        await coreStore.ensureCoreSchema();
        const ctrl = runPreflightCli();
        assert.equal(ctrl.exitCode, 0, 'Healthy R4 control must exit 0');
        assert.equal(ctrl.json.schema.schema_state, 'INSTALLED_R4');
        assert.equal(ctrl.json.financial.ok, true);
    };

    // Positive control: benign extra user table, column, and index do NOT break preflight
    await setupHealthyR4Fixture();
    await pool.query('CREATE TABLE public.user_custom_notes (id SERIAL PRIMARY KEY, note TEXT)');
    await pool.query('ALTER TABLE public.member_applications ADD COLUMN custom_extra_tag TEXT');
    await pool.query('CREATE INDEX idx_custom_extra_tag ON public.member_applications(custom_extra_tag)');
    const benignCli = runPreflightCli();
    assert.equal(benignCli.exitCode, 0, 'Benign extra user objects must not break INSTALLED_R4');
    assert.equal(benignCli.json.schema.schema_state, 'INSTALLED_R4');

    // Positive control: healthy R4 serves actual runtime getMyApplication SQL using member_applications.skills
    const healthyUser = (await pool.query(
        "INSERT INTO public.users (email, password_hash, name) VALUES ('skills.ctrl@sloboda.land', 'hash', 'Skills Ctrl') RETURNING id"
    )).rows[0];
    await pool.query(
        `INSERT INTO public.member_applications (user_id, full_name, email, skills, motivation, status, version)
         VALUES ($1, 'Skills Ctrl', 'skills.ctrl@sloboda.land', 'PG17 SQL', 'Build Sloboda', 'pending', 1)`,
        [healthyUser.id]
    );
    const healthyMyApp = await coreStore.getMyApplication(healthyUser.id);
    assert.equal(healthyMyApp.application.skills, 'PG17 SQL', 'Healthy control must serve member_applications.skills via getMyApplication');

    // Positive controls: clean master NOT_INSTALLED, healthy R1, healthy R2, healthy R3
    await resetBaseSchema();
    const cleanMasterCli = runPreflightCli();
    assert.equal(cleanMasterCli.exitCode, 0);
    assert.equal(cleanMasterCli.json.schema.schema_state, 'NOT_INSTALLED');
    await pool.query(sqlR1);
    const r1CtrlCli = runPreflightCli();
    assert.equal(r1CtrlCli.exitCode, 0);
    assert.equal(r1CtrlCli.json.schema.schema_state, 'INSTALLED_R1');
    await pool.query(sqlR2);
    const r2CtrlCli = runPreflightCli();
    assert.equal(r2CtrlCli.exitCode, 0);
    assert.equal(r2CtrlCli.json.schema.schema_state, 'INSTALLED_R2');
    await pool.query(sqlR3);
    const r3CtrlCli = runPreflightCli();
    assert.equal(r3CtrlCli.exitCode, 0);
    assert.equal(r3CtrlCli.json.schema.schema_state, 'INSTALLED_R3');

    // Helper: run an independent drift mutation on a clean R4 fixture and verify fail-closed exit 2 + zero writes
    const assertSchemaDriftRejected = async (label, mutateFn, assertFn) => {
        await setupHealthyR4Fixture();
        await mutateFn();
        const migCountBefore = (await pool.query('SELECT COUNT(*)::int AS cnt FROM public.schema_migrations')).rows[0].cnt;
        const cli = runPreflightCli();
        assert.equal(cli.exitCode, 2, `[${label}] must fail-closed with exit 2`);
        assert.equal(cli.json.schema.schema_state, 'PARTIAL_OR_INCONSISTENT', `[${label}] must classify PARTIAL_OR_INCONSISTENT`);
        assert.equal(cli.json.financial.ok, false, `[${label}] financial.ok must be false`);
        const migCountAfter = (await pool.query('SELECT COUNT(*)::int AS cnt FROM public.schema_migrations')).rows[0].cnt;
        assert.equal(migCountAfter, migCountBefore, `[${label}] preflight must not mutate schema_migrations`);
        if (assertFn) assertFn(cli.json);
    };

    // Drift 1: missing active-application unique index
    await assertSchemaDriftRejected(
        'missing_active_app_index',
        () => pool.query('DROP INDEX public.uq_member_applications_one_active_per_user_settlement'),
        (j) => assert.ok(j.schema.missing_indexes.includes('uq_member_applications_one_active_per_user_settlement'))
    );

    // Drift 2: same index name + unique/valid/ready, but key is (id) instead of (user_id, settlement_id)
    await assertSchemaDriftRejected(
        'same_name_wrong_key_id',
        async () => {
            await pool.query('DROP INDEX public.uq_member_applications_one_active_per_user_settlement');
            await pool.query('CREATE UNIQUE INDEX uq_member_applications_one_active_per_user_settlement ON public.member_applications(id)');
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('uq_member_applications_one_active_per_user_settlement'))
    );

    // Drift 3: same index name + unique/valid/ready, but owner table is public.users(id)
    await assertSchemaDriftRejected(
        'same_name_wrong_owner_table',
        async () => {
            await pool.query('DROP INDEX public.uq_member_applications_one_active_per_user_settlement');
            await pool.query('CREATE UNIQUE INDEX uq_member_applications_one_active_per_user_settlement ON public.users(id)');
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('uq_member_applications_one_active_per_user_settlement'))
    );

    // Drift 4: right keys (user_id, settlement_id), wrong predicate WHERE status = 'rejected'
    await assertSchemaDriftRejected(
        'wrong_predicate_rejected_only',
        async () => {
            await pool.query('DROP INDEX public.uq_member_applications_one_active_per_user_settlement');
            await pool.query(`CREATE UNIQUE INDEX uq_member_applications_one_active_per_user_settlement ON public.member_applications(user_id, settlement_id) WHERE user_id IS NOT NULL AND status = 'rejected'`);
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('uq_member_applications_one_active_per_user_settlement'))
    );

    // Drift 5: right keys, predicate omits one required active status ('revision_requested')
    await assertSchemaDriftRejected(
        'wrong_predicate_missing_active_status',
        async () => {
            await pool.query('DROP INDEX public.uq_member_applications_one_active_per_user_settlement');
            await pool.query(`CREATE UNIQUE INDEX uq_member_applications_one_active_per_user_settlement ON public.member_applications(user_id, settlement_id) WHERE user_id IS NOT NULL AND status IN ('pending', 'in_review', 'accepted')`);
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('uq_member_applications_one_active_per_user_settlement'))
    );

    // Drift 6: missing member_applications.skills (and verify missing users.membership_status)
    await assertSchemaDriftRejected(
        'missing_member_applications_skills',
        () => pool.query('ALTER TABLE public.member_applications DROP COLUMN skills'),
        (j) => assert.ok(j.schema.missing_columns.includes('member_applications.skills'))
    );
    await assertSchemaDriftRejected(
        'missing_users_membership_status',
        () => pool.query('ALTER TABLE public.users DROP COLUMN membership_status'),
        (j) => assert.ok(j.schema.missing_columns.includes('users.membership_status'))
    );

    // Drift 7: wrong column type (closes_at downgraded to timestamp without time zone, skills narrowed to varchar(1))
    // and wrong nullability (both NOT NULL->nullable AND nullable->NOT NULL on idempotency_key)
    await assertSchemaDriftRejected(
        'wrong_type_closes_at_without_tz',
        () => pool.query('ALTER TABLE public.governance_proposals ALTER COLUMN closes_at TYPE TIMESTAMP'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:governance_proposals.closes_at')))
    );
    await assertSchemaDriftRejected(
        'wrong_type_skills_narrow_varchar1',
        () => pool.query('ALTER TABLE public.member_applications ALTER COLUMN skills TYPE VARCHAR(1)'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:member_applications.skills')))
    );
    await assertSchemaDriftRejected(
        'wrong_type_fingerprint_narrow_varchar1',
        () => pool.query('ALTER TABLE public.contributions ALTER COLUMN request_fingerprint TYPE VARCHAR(1)'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:contributions.request_fingerprint')))
    );
    await assertSchemaDriftRejected(
        'missing_id_default_governance_proposals',
        () => pool.query('ALTER TABLE public.governance_proposals ALTER COLUMN id DROP DEFAULT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_id_default:governance_proposals.id')))
    );
    await assertSchemaDriftRejected(
        'wrong_nullability_contributions_received',
        () => pool.query('ALTER TABLE public.contributions ALTER COLUMN received_kopecks DROP NOT NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_nullable_mismatch:contributions.received_kopecks')))
    );
    await assertSchemaDriftRejected(
        'wrong_nullability_idempotency_key_not_null',
        () => pool.query('ALTER TABLE public.contributions ALTER COLUMN idempotency_key SET NOT NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_nullable_mismatch:contributions.idempotency_key')))
    );

    // Drift 8: missing contributions.idempotency_key uniqueness; separately ledger_expenses.idempotency_key uniqueness
    await assertSchemaDriftRejected(
        'missing_contributions_idempotency_unique',
        () => pool.query('ALTER TABLE public.contributions DROP CONSTRAINT contributions_idempotency_key_key'),
        (j) => assert.ok(j.schema.missing_indexes.includes('contributions_idempotency_key_unique'))
    );
    await assertSchemaDriftRejected(
        'missing_ledger_expenses_idempotency_unique',
        () => pool.query('ALTER TABLE public.ledger_expenses DROP CONSTRAINT ledger_expenses_idempotency_key_key'),
        (j) => assert.ok(j.schema.missing_indexes.includes('ledger_expenses_idempotency_key_unique'))
    );

    // Drift 9: claim_token_hash index with NULLS NOT DISTINCT (rejects multiple NULLs)
    await assertSchemaDriftRejected(
        'claim_token_nulls_not_distinct',
        async () => {
            await pool.query('DROP INDEX public.uq_member_applications_claim_token_hash');
            await pool.query('CREATE UNIQUE INDEX uq_member_applications_claim_token_hash ON public.member_applications(claim_token_hash) NULLS NOT DISTINCT');
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('uq_member_applications_claim_token_hash'))
    );

    // Drift 10: deferrable unique constraint on ON CONFLICT arbiter (both replacing AND reversed-key alongside healthy index)
    await assertSchemaDriftRejected(
        'deferrable_conflict_arbiter',
        async () => {
            await pool.query('ALTER TABLE public.construction_milestones DROP CONSTRAINT construction_milestones_settlement_id_code_key');
            await pool.query('ALTER TABLE public.construction_milestones ADD CONSTRAINT construction_milestones_settlement_id_code_key UNIQUE (settlement_id, code) DEFERRABLE INITIALLY DEFERRED');
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('construction_milestones_settlement_code_unique'))
    );
    await assertSchemaDriftRejected(
        'deferrable_reversed_key_conflict_arbiter',
        async () => {
            await pool.query('ALTER TABLE public.construction_milestones ADD CONSTRAINT uq_milestones_code_settlement_def UNIQUE (code, settlement_id) DEFERRABLE INITIALLY DEFERRED');
        },
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('deferrable_conflict_arbiter_present:construction_milestones_settlement_code_unique')))
    );

    // Drift 11: R4 abstain CHECK without >= 0 lower bound
    await assertSchemaDriftRejected(
        'r4_check_missing_lower_bound',
        async () => {
            await pool.query('ALTER TABLE public.governance_proposals DROP CONSTRAINT chk_governance_proposals_abstain_index');
            await pool.query(`
                ALTER TABLE public.governance_proposals
                ADD CONSTRAINT chk_governance_proposals_abstain_index
                CHECK (legacy_r1_unsupported = TRUE OR abstain_option_index IS NULL OR (abstain_option_index < CASE WHEN options IS NOT NULL AND jsonb_typeof(options) = 'array' THEN jsonb_array_length(options) ELSE 0 END))
            `);
        },
        (j) => assert.ok(j.schema.reasons.includes('missing_r4_safe_abstain_constraint'))
    );

    // Drift 12: R4 abstain CHECK NOT VALID
    await assertSchemaDriftRejected(
        'r4_check_not_valid',
        async () => {
            await pool.query('ALTER TABLE public.governance_proposals DROP CONSTRAINT chk_governance_proposals_abstain_index');
            await pool.query(`
                ALTER TABLE public.governance_proposals
                ADD CONSTRAINT chk_governance_proposals_abstain_index
                CHECK (legacy_r1_unsupported = TRUE OR abstain_option_index IS NULL OR (abstain_option_index >= 0 AND abstain_option_index < CASE WHEN options IS NOT NULL AND jsonb_typeof(options) = 'array' THEN jsonb_array_length(options) ELSE 0 END)) NOT VALID
            `);
        },
        (j) => assert.ok(j.schema.reasons.includes('missing_r4_safe_abstain_constraint'))
    );

    // Drift 13: R4 abstain CHECK with wrong upper bound (ELSE 1) and extra permissive OR TRUE branch
    await assertSchemaDriftRejected(
        'r4_check_wrong_upper_bound',
        async () => {
            await pool.query('ALTER TABLE public.governance_proposals DROP CONSTRAINT chk_governance_proposals_abstain_index');
            await pool.query(`
                ALTER TABLE public.governance_proposals
                ADD CONSTRAINT chk_governance_proposals_abstain_index
                CHECK (legacy_r1_unsupported = TRUE OR abstain_option_index IS NULL OR (abstain_option_index >= 0 AND abstain_option_index < CASE WHEN options IS NOT NULL AND jsonb_typeof(options) = 'array' THEN jsonb_array_length(options) ELSE 1 END))
            `);
        },
        (j) => assert.ok(j.schema.reasons.includes('missing_r4_safe_abstain_constraint'))
    );
    await assertSchemaDriftRejected(
        'r4_check_extra_permissive_branch',
        async () => {
            await pool.query('ALTER TABLE public.governance_proposals DROP CONSTRAINT chk_governance_proposals_abstain_index');
            await pool.query(`
                ALTER TABLE public.governance_proposals
                ADD CONSTRAINT chk_governance_proposals_abstain_index
                CHECK (TRUE OR legacy_r1_unsupported = TRUE OR abstain_option_index IS NULL OR (abstain_option_index >= 0 AND abstain_option_index < CASE WHEN options IS NOT NULL AND jsonb_typeof(options) = 'array' THEN jsonb_array_length(options) ELSE 0 END))
            `);
        },
        (j) => assert.ok(j.schema.reasons.includes('missing_r4_safe_abstain_constraint'))
    );

    // Drift 14: wrong relation kind (view spoofing a core table)
    await assertSchemaDriftRejected(
        'wrong_relation_kind_view',
        async () => {
            await pool.query('DROP TABLE public.sloboda_core_gates');
            await pool.query("CREATE VIEW public.sloboda_core_gates AS SELECT 'ledger_integrity'::varchar(64) AS gate_key, FALSE AS is_blocked, '{}'::jsonb AS report_json, NOW() AS checked_at");
        },
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('invalid_relation_kind:sloboda_core_gates:v')))
    );

    // =========================================================================
    // [R6 / SLB-R5-PRO-01, PRO-03, PRO-04, OBS-REORDERED-UNIQUE & Gate A]
    // Independent PG17 negative & positive controls for complete column contracts,
    // numeric(12,2) scale/capacity, defaults, schema_migrations shape/arbiter,
    // and NND companion / reordered ordinary unique index semantics.
    // =========================================================================
    console.log('=== [R6] SLB-R5-PRO-01 / PRO-03 / PRO-04 PG17 Regression Matrix ===');

    // PRO-01: Missing required runtime columns (all 4 confirmed audit misses + additional runtime columns)
    await assertSchemaDriftRejected(
        'pro01_missing_governance_proposals_share_class',
        () => pool.query('ALTER TABLE public.governance_proposals DROP COLUMN share_class'),
        (j) => assert.ok(j.schema.missing_columns.includes('governance_proposals.share_class'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_governance_proposals_protocol_json',
        () => pool.query('ALTER TABLE public.governance_proposals DROP COLUMN protocol_json'),
        (j) => assert.ok(j.schema.missing_columns.includes('governance_proposals.protocol_json'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_governance_ballots_cast_at',
        () => pool.query('ALTER TABLE public.governance_ballots DROP COLUMN cast_at'),
        (j) => assert.ok(j.schema.missing_columns.includes('governance_ballots.cast_at'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_construction_milestones_photo_url',
        () => pool.query('ALTER TABLE public.construction_milestones DROP COLUMN photo_url'),
        (j) => assert.ok(j.schema.missing_columns.includes('construction_milestones.photo_url'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_construction_milestones_updated_at',
        () => pool.query('ALTER TABLE public.construction_milestones DROP COLUMN updated_at'),
        (j) => assert.ok(j.schema.missing_columns.includes('construction_milestones.updated_at'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_council_delegations_term_starts_at',
        () => pool.query('ALTER TABLE public.council_delegations DROP COLUMN term_starts_at'),
        (j) => assert.ok(j.schema.missing_columns.includes('council_delegations.term_starts_at'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_users_status',
        () => pool.query('ALTER TABLE public.users DROP COLUMN status'),
        (j) => assert.ok(j.schema.missing_columns.includes('users.status'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_role',
        () => pool.query('ALTER TABLE public.forum_roles DROP COLUMN role'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_roles.role'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_can_post',
        () => pool.query('ALTER TABLE public.forum_roles DROP COLUMN can_post'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_roles.can_post'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_bans_is_active',
        () => pool.query('ALTER TABLE public.forum_bans DROP COLUMN is_active'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_bans.is_active'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_bans_banned_by',
        () => pool.query('ALTER TABLE public.forum_bans DROP COLUMN banned_by'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_bans.banned_by'))
    );
    await assertSchemaDriftRejected(
        'pro01_wrong_nullability_forum_bans_banned_by_not_null',
        () => pool.query('ALTER TABLE public.forum_bans ALTER COLUMN banned_by SET NOT NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_nullable_mismatch:forum_bans.banned_by')))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_bans_banned_at',
        () => pool.query('ALTER TABLE public.forum_bans DROP COLUMN banned_at'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_bans.banned_at'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_default_forum_bans_banned_at',
        () => pool.query('ALTER TABLE public.forum_bans ALTER COLUMN banned_at DROP DEFAULT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_default:forum_bans.banned_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_wrong_default_forum_bans_banned_at_static_timestamp',
        () => pool.query("ALTER TABLE public.forum_bans ALTER COLUMN banned_at SET DEFAULT TIMESTAMP '2000-01-01 00:00:00'"),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_default_mismatch:forum_bans.banned_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_wrong_default_forum_bans_banned_at_clock_timestamp',
        () => pool.query('ALTER TABLE public.forum_bans ALTER COLUMN banned_at SET DEFAULT clock_timestamp()'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_default_mismatch:forum_bans.banned_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_moderates_all_categories',
        () => pool.query('ALTER TABLE public.forum_roles DROP COLUMN moderates_all_categories'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_roles.moderates_all_categories'))
    );
    await assertSchemaDriftRejected(
        'pro01_forum_roles_moderates_all_categories_not_null_no_default',
        async () => {
            await pool.query('ALTER TABLE public.forum_roles ALTER COLUMN moderates_all_categories SET NOT NULL');
            await pool.query('ALTER TABLE public.forum_roles ALTER COLUMN moderates_all_categories DROP DEFAULT');
        },
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_default:forum_roles.moderates_all_categories')))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_promoted_at',
        () => pool.query('ALTER TABLE public.forum_roles DROP COLUMN promoted_at'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_roles.promoted_at'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_promoted_by',
        () => pool.query('ALTER TABLE public.forum_roles DROP COLUMN promoted_by'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_roles.promoted_by'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_updated_at',
        () => pool.query('ALTER TABLE public.forum_roles DROP COLUMN updated_at'),
        (j) => assert.ok(j.schema.missing_columns.includes('forum_roles.updated_at'))
    );
    await assertSchemaDriftRejected(
        'pro01_forum_roles_created_at_not_null_no_default',
        async () => {
            await pool.query('ALTER TABLE public.forum_roles ALTER COLUMN created_at SET NOT NULL');
            await pool.query('ALTER TABLE public.forum_roles ALTER COLUMN created_at DROP DEFAULT');
        },
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_default:forum_roles.created_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_forum_roles_updated_at_not_null_no_default',
        async () => {
            await pool.query('ALTER TABLE public.forum_roles ALTER COLUMN updated_at SET NOT NULL');
            await pool.query('ALTER TABLE public.forum_roles ALTER COLUMN updated_at DROP DEFAULT');
        },
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_default:forum_roles.updated_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_roles_user_id_arbiter',
        () => pool.query('ALTER TABLE public.forum_roles DROP CONSTRAINT forum_roles_user_id_key'),
        (j) => assert.ok(j.schema.missing_indexes.includes('forum_roles_user_id_unique'))
    );
    await assertSchemaDriftRejected(
        'pro01_deferrable_forum_roles_user_id_arbiter',
        async () => {
            await pool.query('ALTER TABLE public.forum_roles DROP CONSTRAINT forum_roles_user_id_key');
            await pool.query('ALTER TABLE public.forum_roles ADD CONSTRAINT uq_forum_roles_user_id_def UNIQUE (user_id) DEFERRABLE INITIALLY DEFERRED');
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('forum_roles_user_id_unique'))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_forum_reputation_user_id_arbiter',
        () => pool.query('ALTER TABLE public.forum_reputation DROP CONSTRAINT forum_reputation_user_id_key'),
        (j) => assert.ok(j.schema.missing_indexes.includes('forum_reputation_user_id_unique'))
    );
    await assertSchemaDriftRejected(
        'pro01_deferrable_forum_reputation_user_id_arbiter',
        async () => {
            await pool.query('ALTER TABLE public.forum_reputation DROP CONSTRAINT forum_reputation_user_id_key');
            await pool.query('ALTER TABLE public.forum_reputation ADD CONSTRAINT uq_forum_reputation_user_id_def UNIQUE (user_id) DEFERRABLE INITIALLY DEFERRED');
        },
        (j) => assert.ok(j.schema.missing_indexes.includes('forum_reputation_user_id_unique'))
    );

    // PRO-01: Wrong type, both-side nullability, missing default, privilege-changing/case-mismatched/NULL default, and schema_migrations shape/arbiter
    await assertSchemaDriftRejected(
        'pro01_privilege_changing_default_membership_status',
        () => pool.query("ALTER TABLE public.users ALTER COLUMN membership_status SET DEFAULT 'accepted'"),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_default_mismatch:users.membership_status')))
    );
    await assertSchemaDriftRejected(
        'pro01_case_mismatched_default_membership_status',
        () => pool.query("ALTER TABLE public.users ALTER COLUMN membership_status SET DEFAULT 'OBSERVER'"),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_default_mismatch:users.membership_status')))
    );
    await assertSchemaDriftRejected(
        'pro01_null_default_schema_migrations_applied_at',
        () => pool.query('ALTER TABLE public.schema_migrations ALTER COLUMN applied_at SET DEFAULT NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_default:schema_migrations.applied_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_wrong_type_protocol_json_text',
        () => pool.query('ALTER TABLE public.governance_proposals ALTER COLUMN protocol_json TYPE TEXT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:governance_proposals.protocol_json')))
    );
    await assertSchemaDriftRejected(
        'pro01_wrong_nullability_ballots_cast_at_nullable',
        () => pool.query('ALTER TABLE public.governance_ballots ALTER COLUMN cast_at DROP NOT NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_nullable_mismatch:governance_ballots.cast_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_wrong_nullability_share_class_not_null',
        () => pool.query('ALTER TABLE public.governance_proposals ALTER COLUMN share_class SET NOT NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_nullable_mismatch:governance_proposals.share_class')))
    );
    await assertSchemaDriftRejected(
        'pro01_missing_default_voter_receipts_cast_at',
        () => pool.query('ALTER TABLE public.governance_voter_receipts ALTER COLUMN cast_at DROP DEFAULT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_missing_default:governance_voter_receipts.cast_at')))
    );
    await assertSchemaDriftRejected(
        'pro01_schema_migrations_missing_version_no_crash',
        () => pool.query('ALTER TABLE public.schema_migrations DROP COLUMN version'),
        (j) => assert.ok(j.schema.missing_columns.includes('schema_migrations.version'))
    );
    await assertSchemaDriftRejected(
        'pro01_schema_migrations_missing_unique_arbiter',
        () => pool.query('ALTER TABLE public.schema_migrations DROP CONSTRAINT schema_migrations_pkey'),
        (j) => assert.ok(j.schema.missing_indexes.includes('schema_migrations_version_unique'))
    );

    // PRO-03: Numeric precision/scale/capacity contract on construction_milestones.planned_qty & actual_qty
    await assertSchemaDriftRejected(
        'pro03_planned_qty_numeric_12_0',
        () => pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN planned_qty TYPE NUMERIC(12,0)'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:construction_milestones.planned_qty')))
    );
    await assertSchemaDriftRejected(
        'pro03_actual_qty_numeric_12_0',
        () => pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN actual_qty TYPE NUMERIC(12,0)'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:construction_milestones.actual_qty')))
    );
    await assertSchemaDriftRejected(
        'pro03_planned_qty_capacity_boundary_numeric_11_2',
        () => pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN planned_qty TYPE NUMERIC(11,2)'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:construction_milestones.planned_qty')))
    );
    await assertSchemaDriftRejected(
        'pro03_planned_qty_small_capacity_numeric_1_0',
        async () => {
            await pool.query('DELETE FROM public.construction_milestones');
            await pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN planned_qty TYPE NUMERIC(1,0)');
        },
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:construction_milestones.planned_qty')))
    );
    await assertSchemaDriftRejected(
        'pro03_planned_qty_numeric_14_4_scale_mismatch',
        () => pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN planned_qty TYPE NUMERIC(14,4)'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:construction_milestones.planned_qty')))
    );
    await assertSchemaDriftRejected(
        'pro03_planned_qty_unconstrained_numeric_rejected',
        () => pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN planned_qty TYPE NUMERIC'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('column_type_mismatch:construction_milestones.planned_qty')))
    );

    // PRO-03 positive controls: lossless integer-capacity widening NUMERIC(14,2) passes,
    // and healthy NUMERIC(12,2) persists & returns fractional 1.25 + photo_url via upsertConstructionMilestone
    await setupHealthyR4Fixture();
    await pool.query('ALTER TABLE public.construction_milestones ALTER COLUMN planned_qty TYPE NUMERIC(14,2)');
    const widenedNumericCli = runPreflightCli();
    assert.equal(widenedNumericCli.exitCode, 0, 'NUMERIC(14,2) widening preserving exact scale=2 must pass preflight');
    assert.equal(widenedNumericCli.json.schema.schema_state, 'INSTALLED_R4');

    await setupHealthyR4Fixture();
    const fracMilestone = await coreStore.upsertConstructionMilestone({
        settlement_id: 'sloboda-pilot',
        code: 'R6_FRAC_ROAD',
        title: 'Fractional Road Segment',
        category: 'roads',
        unit: 'км',
        planned_qty: 1.25,
        actual_qty: 1.25,
        budget_kopecks: 250000,
        status: 'in_progress',
        photo_url: 'https://example.invalid/r6-road.jpg',
    });
    assert.equal(Number(fracMilestone.planned_qty), 1.25, 'Healthy NUMERIC(12,2) must persist and return 1.25 planned_qty');
    assert.equal(Number(fracMilestone.actual_qty), 1.25, 'Healthy NUMERIC(12,2) must persist and return 1.25 actual_qty');
    assert.equal(fracMilestone.photo_url, 'https://example.invalid/r6-road.jpg', 'Milestone upsert must persist photo_url');

    // Positive runtime control: named governance proposal create -> open -> cast named ballot -> close (exercises share_class, cast_at, protocol_json)
    const govAdminId = (await pool.query("INSERT INTO admins (email, name, role) VALUES ('r6.gov@sloboda.land', 'R6 Gov Admin', 'super_admin') RETURNING id")).rows[0].id;
    const govVoterId = (await pool.query("INSERT INTO users (email, name, status, membership_status, settlement_id) VALUES ('r6.voter@sloboda.land', 'R6 Voter', 'active', 'accepted', 'sloboda-pilot') RETURNING id")).rows[0].id;
    const namedProp = await coreStore.createProposal({
        title: 'R6 Named Governance Runtime Control',
        vote_type: 'council_election',
        authoritative_engine: 'native_named',
        secret_ballot: false,
        share_class: 'A',
        terms_version: 'v1',
        seats_count: 1,
        quorum_members_pct: 50,
        options: ['Approve', 'Reject'],
    }, govAdminId);
    await coreStore.openProposal(namedProp.id);
    await coreStore.castGovernanceBallot({ proposalId: namedProp.id, userId: govVoterId, chamber: 'member', optionIndex: 0 });
    const namedClosed = await coreStore.closeProposal(namedProp.id);
    assert.equal(namedClosed.outcome.adopted, true, 'Healthy named governance lifecycle must close and adopt');
    const namedProtocolRow = (await pool.query('SELECT share_class, protocol_json FROM public.governance_proposals WHERE id = $1', [namedProp.id])).rows[0];
    assert.equal(namedProtocolRow.share_class, 'A');
    assert.ok(namedProtocolRow.protocol_json && typeof namedProtocolRow.protocol_json === 'object');

    // PRO-04 & OBS-REORDERED-UNIQUE positive & negative controls
    await setupHealthyR4Fixture();
    await pool.query('CREATE UNIQUE INDEX idx_benign_partial_nnd_contrib ON public.contributions(idempotency_key) NULLS NOT DISTINCT WHERE idempotency_key IS NOT NULL');
    const benignPartialNndCli = runPreflightCli();
    assert.equal(benignPartialNndCli.exitCode, 0, 'Benign partial NND WHERE idempotency_key IS NOT NULL alongside healthy full unique index must pass');
    assert.equal(benignPartialNndCli.json.schema.schema_state, 'INSTALLED_R4');

    await setupHealthyR4Fixture();
    await pool.query('ALTER TABLE public.construction_milestones DROP CONSTRAINT construction_milestones_settlement_id_code_key');
    await pool.query('ALTER TABLE public.construction_milestones ADD CONSTRAINT uq_milestones_code_settlement_rev UNIQUE (code, settlement_id)');
    const reorderedOrdinaryCli = runPreflightCli();
    assert.equal(reorderedOrdinaryCli.exitCode, 0, 'Semantically equivalent reordered ordinary unique index must pass preflight');
    assert.equal(reorderedOrdinaryCli.json.schema.schema_state, 'INSTALLED_R4');

    // Negative controls preserved: full NND companion, partial WHERE IS NULL NND companion, duplicate-key NND companion
    await assertSchemaDriftRejected(
        'pro04_full_nnd_companion_rejected',
        () => pool.query('CREATE UNIQUE INDEX idx_bad_full_nnd_contrib ON public.contributions(idempotency_key) NULLS NOT DISTINCT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('nulls_not_distinct_companion_present:contributions_idempotency_key_unique')))
    );
    await assertSchemaDriftRejected(
        'pro04_partial_is_null_nnd_companion_rejected',
        () => pool.query('CREATE UNIQUE INDEX idx_bad_isnull_nnd_contrib ON public.contributions(idempotency_key) NULLS NOT DISTINCT WHERE idempotency_key IS NULL'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('nulls_not_distinct_companion_present:contributions_idempotency_key_unique')))
    );
    await assertSchemaDriftRejected(
        'pro04_duplicate_key_nnd_companion_rejected',
        () => pool.query('CREATE UNIQUE INDEX idx_bad_dupkey_nnd_contrib ON public.contributions(idempotency_key, idempotency_key) NULLS NOT DISTINCT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('nulls_not_distinct_companion_present:contributions_idempotency_key_unique')))
    );
    await assertSchemaDriftRejected(
        'pro04_multicolumn_nnd_companion_rejected',
        () => pool.query('CREATE UNIQUE INDEX idx_bad_multicol_nnd_claim ON public.member_applications(claim_token_hash, settlement_id) NULLS NOT DISTINCT'),
        (j) => assert.ok(j.schema.reasons.some((r) => r.includes('nulls_not_distinct_companion_present:uq_member_applications_claim_token_hash')))
    );
    // Gate B #3: NOT_INSTALLED shortcut must reject existing schema_migrations lacking unique arbiter on version
    await resetBaseSchema();
    await pool.query('CREATE TABLE public.schema_migrations (version VARCHAR(64) NOT NULL, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)');
    const badSmPreInstallCli = runPreflightCli();
    assert.equal(badSmPreInstallCli.exitCode, 2, 'Pre-install schema_migrations without unique(version) must fail-closed with exit 2');
    assert.equal(badSmPreInstallCli.json.schema.schema_state, 'PARTIAL_OR_INCONSISTENT');
    assert.ok(badSmPreInstallCli.json.schema.missing_indexes.includes('schema_migrations_version_unique'));
    console.log('PASS [R5/R6] All PG17 schema drift negative controls, PRO-01/PRO-03/PRO-04 & healthy runtime controls verified');

    // Verify empty rollback removes R4 marker too, preflight reports NOT_INSTALLED, and reinstall reaches INSTALLED_R4
    await resetBaseSchema();
    await coreStore.ensureCoreSchema();
    await pool.query('DELETE FROM public.construction_milestones');
    await pool.query('DELETE FROM public.sloboda_core_gates');
    await pool.query(sqlRollback);
    const afterEmptyRollbackCli = runPreflightCli();
    assert.equal(afterEmptyRollbackCli.exitCode, 0, 'Empty rollback must leave clean NOT_INSTALLED state');
    assert.equal(afterEmptyRollbackCli.json.schema.schema_state, 'NOT_INSTALLED');
    await coreStore.ensureCoreSchema();
    const afterReinstallCli = runPreflightCli();
    assert.equal(afterReinstallCli.exitCode, 0);
    assert.equal(afterReinstallCli.json.schema.schema_state, 'INSTALLED_R4');

    // =========================================================================
    // [R5 / SLB-R4-03] Balanced R1 Expense + Contribution Upgrade -> Concurrent
    // Whitespace Replay (with pg_locks Contention Proof) -> Read-Only Reconciliation
    // =========================================================================
    console.log('=== [R5 / SLB-R4-03] Balanced R1 Expense Upgrade & Concurrent Replay ===');
    await resetBaseSchema();
    const r4AdminId2 = (await pool.query("INSERT INTO admins (email, name, role) VALUES ('r4b@sloboda.land', 'R4B Admin', 'super_admin') RETURNING id")).rows[0].id;
    // Install ONLY R1 schema before seeding balanced historical records
    await pool.query(sqlR1);

    // Seed balanced R1 contribution (received=120000, available=105000, reserved=15000) + receipt posting
    const r1LegContrib2 = (await pool.query(`
        INSERT INTO contributions
            (settlement_id, purpose, contributor_name, received_kopecks, available_kopecks, reserved_kopecks, paid_kopecks, refunded_kopecks, status, ledger_mode, idempotency_key, verified_by)
        VALUES ('sloboda-pilot', 'r4-replay', 'R1 Contrib Donor', 120000, 105000, 15000, 0, 0, 'partially_allocated', 'verified_receipt', 'r1 contrib 1', $1)
        RETURNING *
    `, [r4AdminId2])).rows[0];
    await pool.query(
        `INSERT INTO ledger_postings (posting_type, contribution_id, amount_kopecks, actor_admin_id, note) VALUES ('receipt', $1, 120000, $2, 'R1 receipt')`,
        [r1LegContrib2.id, r4AdminId2]
    );

    // Seed balanced R1 expense strictly using R1 columns (no financial_status, dispute_status, version, request_fingerprint)
    const r1LegExp = (await pool.query(`
        INSERT INTO ledger_expenses
            (settlement_id, purpose, title, category, amount_kopecks, asset_name, allocation_rule, status, idempotency_key, approved_by)
        VALUES ('sloboda-pilot', 'r4-replay', 'Legacy R1 Expense', 'equipment', 15000, 'Legacy R1 Expense', 'fifo', 'reserved', 'r1 exp 1', $1)
        RETURNING *
    `, [r4AdminId2])).rows[0];
    const r1LegAlloc = (await pool.query(
        `INSERT INTO expense_allocations (expense_id, contribution_id, amount_kopecks, allocation_rule, financing_share_label, legal_right_type)
         VALUES ($1, $2, 15000, 'fifo', '100%', 'observer_trace')
         RETURNING *`,
        [r1LegExp.id, r1LegContrib2.id]
    )).rows[0];
    const r1LegReservePost = (await pool.query(
        `INSERT INTO ledger_postings (posting_type, contribution_id, expense_id, amount_kopecks, actor_admin_id, note)
         VALUES ('reserve', $1, $2, 15000, $3, 'Legacy R1 Expense')
         RETURNING *`,
        [r1LegContrib2.id, r1LegExp.id, r4AdminId2]
    )).rows[0];

    // Baseline 1: pre-upgrade R1 snapshot
    const r1Baseline = {
        contribId: Number(r1LegContrib2.id),
        expenseId: Number(r1LegExp.id),
        allocId: Number(r1LegAlloc.id),
        reservePostId: Number(r1LegReservePost.id),
        received: '120000',
        available: '105000',
        reserved: '15000',
        paid: '0',
        refunded: '0',
    };
    const r1PreUpgradeCli = runPreflightCli();
    assert.equal(r1PreUpgradeCli.exitCode, 0, 'Pre-upgrade R1 balanced fixture must pass preflight');
    assert.equal(r1PreUpgradeCli.json.schema.schema_state, 'INSTALLED_R1');
    assert.equal(r1PreUpgradeCli.json.financial.ok, true);

    // Upgrade the SAME database from R1 -> R4
    await coreStore.ensureCoreSchema();

    // Baseline 2: immediate post-upgrade R4 snapshot (BEFORE any replay or gate refresh)
    const preReplayCli = runPreflightCli();
    assert.equal(preReplayCli.exitCode, 0, 'Post-upgrade R4 pre-replay read-only preflight must pass');
    assert.equal(preReplayCli.json.schema.schema_state, 'INSTALLED_R4');
    assert.equal(preReplayCli.json.financial.ok, true);
    assert.equal(preReplayCli.json.financial.discrepancies.length, 0);
    const gatePreReplay = (await pool.query("SELECT is_blocked FROM public.sloboda_core_gates WHERE gate_key = 'ledger_integrity'")).rows[0];
    assert.equal(gatePreReplay?.is_blocked, false, 'Ledger gate must be open after R1->R4 upgrade');

    const postUpgradeExpRow = (await pool.query('SELECT * FROM ledger_expenses WHERE id = $1', [r1Baseline.expenseId])).rows[0];
    assert.equal(postUpgradeExpRow.financial_status, 'reserved', 'R2 backfill must set financial_status=reserved');
    assert.equal(postUpgradeExpRow.dispute_status, 'none', 'R2 backfill must set dispute_status=none');
    assert.equal(Number(postUpgradeExpRow.version), 1, 'R2 backfill must set version=1');
    assert.equal(postUpgradeExpRow.request_fingerprint, null, 'Legacy R1 expense must preserve NULL request_fingerprint');

    const snapshotState = async () => {
        const c = (await pool.query(
            `SELECT id, received_kopecks::text, available_kopecks::text, reserved_kopecks::text, paid_kopecks::text, refunded_kopecks::text
             FROM contributions WHERE id = $1`,
            [r1Baseline.contribId]
        )).rows[0];
        const allocs = (await pool.query(
            `SELECT id, expense_id, contribution_id, amount_kopecks::text
             FROM expense_allocations WHERE expense_id = $1 ORDER BY id ASC`,
            [r1Baseline.expenseId]
        )).rows;
        const postings = (await pool.query(
            `SELECT id, posting_type, contribution_id, expense_id, amount_kopecks::text
             FROM ledger_postings WHERE contribution_id = $1 OR expense_id = $2 ORDER BY id ASC`,
            [r1Baseline.contribId, r1Baseline.expenseId]
        )).rows;
        const totals = (await pool.query(`
            SELECT
                (SELECT COUNT(*)::int FROM contributions) AS contributions_count,
                (SELECT COUNT(*)::int FROM ledger_expenses) AS expenses_count,
                (SELECT COUNT(*)::int FROM expense_allocations) AS allocations_count,
                (SELECT COUNT(*)::int FROM ledger_postings) AS postings_count
        `)).rows[0];
        return { c, allocs, postings, totals };
    };
    const postUpgradeSnap = await snapshotState();
    assert.equal(postUpgradeSnap.c.received_kopecks, r1Baseline.received);
    assert.equal(postUpgradeSnap.c.available_kopecks, r1Baseline.available);
    assert.equal(postUpgradeSnap.c.reserved_kopecks, r1Baseline.reserved);
    assert.equal(postUpgradeSnap.c.paid_kopecks, r1Baseline.paid);
    assert.equal(postUpgradeSnap.c.refunded_kopecks, r1Baseline.refunded);
    assert.equal(postUpgradeSnap.allocs.length, 1);
    assert.equal(Number(postUpgradeSnap.allocs[0].id), r1Baseline.allocId);
    assert.equal(postUpgradeSnap.postings.length, 2);
    assert.ok(postUpgradeSnap.postings.some((p) => Number(p.id) === r1Baseline.reservePostId && p.posting_type === 'reserve'));
    assert.deepEqual(postUpgradeSnap.totals, { contributions_count: 1, expenses_count: 1, allocations_count: 1, postings_count: 2 });

    const replayAdminId = r4AdminId2;
    const replayContribRow = r1LegContrib2;

    // 1. Legacy R1 contribution replay (compact, multi-space, overlength, 409 mismatch)
    const replayPayload = {
        settlement_id: 'sloboda-pilot',
        purpose: 'r4-replay',
        contributor_name: 'R1 Contrib Donor',
        amount_kopecks: 120000,
        ledger_mode: 'verified_receipt',
        idempotency_key: 'r1   contrib   1',
    };
    const r1Replay1 = await coreStore.recordContribution(replayPayload, replayAdminId);
    assert.equal(r1Replay1.idempotent_replay, true);
    assert.equal(r1Replay1.contribution.id, replayContribRow.id);

    const [conc1, conc2] = await Promise.all([
        coreStore.recordContribution(replayPayload, replayAdminId),
        coreStore.recordContribution({ ...replayPayload, idempotency_key: 'r1 contrib 1' }, replayAdminId),
    ]);
    assert.equal(conc1.idempotent_replay, true);
    assert.equal(conc2.idempotent_replay, true);
    assert.equal(conc1.contribution.id, replayContribRow.id);
    assert.equal(conc2.contribution.id, replayContribRow.id);

    await assert.rejects(
        () => coreStore.recordContribution({ ...replayPayload, amount_kopecks: 999999 }, replayAdminId),
        (err) => err.status === 409
    );

    const overlengthLegacyKey = `r1${' '.repeat(120)}contrib 1`;
    assert.ok(overlengthLegacyKey.length > 128);
    const overLegRes = await coreStore.recordContribution({ ...replayPayload, idempotency_key: overlengthLegacyKey }, replayAdminId);
    assert.equal(overLegRes.idempotent_replay, true);
    assert.equal(overLegRes.contribution.id, replayContribRow.id);

    // 2. Legacy R1 EXPENSE replay on the SAME migrated balanced R1 record:
    //    compact, multi-space, overlength raw key, 409 mutated payload, and pg_locks contention proof
    const legExpBasePayload = {
        settlement_id: 'sloboda-pilot',
        purpose: 'r4-replay',
        title: 'Legacy R1 Expense',
        category: 'equipment',
        amount_kopecks: 15000,
        mark_paid: false,
    };
    const legExpCompact = await coreStore.createAndAllocateExpense({ ...legExpBasePayload, idempotency_key: 'r1 exp 1' }, replayAdminId);
    assert.equal(legExpCompact.idempotent_replay, true);
    assert.equal(legExpCompact.expense.id, r1Baseline.expenseId);

    const legExpMulti = await coreStore.createAndAllocateExpense({ ...legExpBasePayload, idempotency_key: 'r1   exp   1' }, replayAdminId);
    assert.equal(legExpMulti.idempotent_replay, true);
    assert.equal(legExpMulti.expense.id, r1Baseline.expenseId);

    const legOverExpKey = `r1${' '.repeat(125)}exp 1`;
    assert.ok(legOverExpKey.length > 128);
    const legOverExpRes = await coreStore.createAndAllocateExpense({ ...legExpBasePayload, idempotency_key: legOverExpKey }, replayAdminId);
    assert.equal(legOverExpRes.idempotent_replay, true);
    assert.equal(legOverExpRes.expense.id, r1Baseline.expenseId);

    // Mutated payload on migrated R1 expense -> 409 (both amount mismatch and mark_paid mismatch)
    await assert.rejects(
        () => coreStore.createAndAllocateExpense({ ...legExpBasePayload, amount_kopecks: 16000, idempotency_key: 'r1   exp   1' }, replayAdminId),
        (err) => err.status === 409
    );
    await assert.rejects(
        () => coreStore.createAndAllocateExpense({ ...legExpBasePayload, mark_paid: true, idempotency_key: 'r1   exp   1' }, replayAdminId),
        (err) => err.status === 409
    );

    // Truly overlength collapsed key (>128 chars even after whitespace collapse) -> fail-closed 400
    await assert.rejects(
        () => coreStore.createAndAllocateExpense({ ...legExpBasePayload, idempotency_key: 'x'.repeat(129) }, replayAdminId),
        (err) => err.status === 400
    );

    // Deterministic advisory-lock contention proof using distinct PG sessions & pg_locks inspection:
    // synchronize BOTH compact and multi-space legacy expense replay contenders behind the canonical lock!
    const lockHolder = await pool.connect();
    try {
        await lockHolder.query('BEGIN');
        await lockHolder.query("SELECT pg_advisory_xact_lock(hashtext('expense_idem:r1 exp 1'))");
        const holderLock = (await lockHolder.query(`
            SELECT classid, objid, objsubid, pid
            FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted = TRUE
        `)).rows[0];
        assert.ok(holderLock, 'Lock holder must hold the canonical expense advisory lock');

        let resolvedCount = 0;
        const contenderMulti = coreStore.createAndAllocateExpense(
            { ...legExpBasePayload, idempotency_key: 'r1   exp   1' },
            replayAdminId
        ).then((res) => { resolvedCount += 1; return res; });
        const contenderCompact = coreStore.createAndAllocateExpense(
            { ...legExpBasePayload, idempotency_key: 'r1 exp 1' },
            replayAdminId
        ).then((res) => { resolvedCount += 1; return res; });

        let observedBothWaiting = false;
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            const waitRows = (await pool.query(
                `SELECT pid FROM pg_locks
                 WHERE locktype = 'advisory'
                   AND classid = $1 AND objid = $2 AND objsubid = $3
                   AND granted = FALSE`,
                [holderLock.classid, holderLock.objid, holderLock.objsubid]
            )).rows;
            if (waitRows.length >= 2) {
                observedBothWaiting = true;
                break;
            }
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(observedBothWaiting, true, 'Both compact and multi-space contenders must be observed waiting in pg_locks on the exact canonical advisory lock');
        assert.equal(resolvedCount, 0, 'Neither contender may resolve while advisory lock is held');

        await lockHolder.query('COMMIT');
        const [resMulti, resCompact] = await Promise.all([contenderMulti, contenderCompact]);
        assert.equal(resMulti.idempotent_replay, true);
        assert.equal(resCompact.idempotent_replay, true);
        assert.equal(resMulti.expense.id, r1Baseline.expenseId);
        assert.equal(resCompact.expense.id, r1Baseline.expenseId);
    } finally {
        await lockHolder.query('ROLLBACK').catch(() => {});
        lockHolder.release();
    }

    // Verify exact unchanged monetary buckets, allocations, and postings vs post-upgrade snapshot
    const postLegacyReplaySnap = await snapshotState();
    assert.deepEqual(postLegacyReplaySnap, postUpgradeSnap, 'Legacy R1 contribution/expense replays and rejections must leave monetary buckets, allocations, and postings byte-for-byte identical');

    // Fresh read-only reconciliation BEFORE any gate-refresh write
    const postLegacyReplayCli = runPreflightCli();
    assert.equal(postLegacyReplayCli.exitCode, 0, 'Fresh read-only reconciliation after legacy R1 expense replay must exit 0');
    assert.equal(postLegacyReplayCli.json.financial.ok, true);
    assert.equal(postLegacyReplayCli.json.financial.discrepancies.length, 0);

    // 3. Modern keys: 'modern key' vs 'modern  key' distinct; overlength anti-aliasing (400);
    //    synchronized concurrent first-write on fresh modern expense key proves exactly-once creation.
    const modC1 = await coreStore.recordContribution({ ...replayPayload, amount_kopecks: 50000, idempotency_key: 'modern key' }, replayAdminId);
    const modC2 = await coreStore.recordContribution({ ...replayPayload, amount_kopecks: 50000, idempotency_key: 'modern  key' }, replayAdminId);
    assert.equal(modC1.idempotent_replay, false);
    assert.equal(modC2.idempotent_replay, false);
    assert.notEqual(modC1.contribution.id, modC2.contribution.id);
    await assert.rejects(
        () => coreStore.recordContribution({ ...replayPayload, amount_kopecks: 50000, idempotency_key: `modern${' '.repeat(125)}key` }, replayAdminId),
        (err) => err.status === 400,
        'Overlength whitespace key MUST reject 400 instead of aliasing a modern compact contribution key'
    );

    const modE1 = await coreStore.createAndAllocateExpense({
        settlement_id: 'sloboda-pilot',
        purpose: 'r4-replay',
        title: 'Modern Exp 1',
        category: 'equipment',
        amount_kopecks: 20000,
        mark_paid: false,
        idempotency_key: 'mod exp',
    }, replayAdminId);
    const modE2 = await coreStore.createAndAllocateExpense({
        settlement_id: 'sloboda-pilot',
        purpose: 'r4-replay',
        title: 'Modern Exp 1',
        category: 'equipment',
        amount_kopecks: 20000,
        mark_paid: false,
        idempotency_key: 'mod  exp',
    }, replayAdminId);
    assert.equal(modE1.idempotent_replay, false);
    assert.equal(modE2.idempotent_replay, false);
    assert.notEqual(modE1.expense.id, modE2.expense.id);

    const allocsBeforeOverExp = (await pool.query('SELECT COUNT(*)::int AS cnt FROM expense_allocations')).rows[0].cnt;
    const postingsBeforeOverExp = (await pool.query('SELECT COUNT(*)::int AS cnt FROM ledger_postings')).rows[0].cnt;
    await assert.rejects(
        () => coreStore.createAndAllocateExpense({
            settlement_id: 'sloboda-pilot',
            purpose: 'r4-replay',
            title: 'Modern Exp 1',
            category: 'equipment',
            amount_kopecks: 20000,
            mark_paid: false,
            idempotency_key: `mod${' '.repeat(125)}exp`,
        }, replayAdminId),
        (err) => err.status === 400,
        'Overlength whitespace key MUST reject 400 instead of aliasing a modern compact expense key'
    );
    assert.equal((await pool.query('SELECT COUNT(*)::int AS cnt FROM expense_allocations')).rows[0].cnt, allocsBeforeOverExp);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS cnt FROM ledger_postings')).rows[0].cnt, postingsBeforeOverExp);

    // Synchronized concurrent first-write race on a fresh modern expense key with exact persisted delta proof
    const beforeRaceTotals = (await pool.query(`
        SELECT
            (SELECT COUNT(*)::int FROM ledger_expenses) AS expenses_count,
            (SELECT COUNT(*)::int FROM expense_allocations) AS allocations_count,
            (SELECT COUNT(*)::int FROM ledger_postings) AS postings_count,
            (SELECT COALESCE(SUM(available_kopecks), 0)::bigint::text FROM contributions) AS sum_avail,
            (SELECT COALESCE(SUM(reserved_kopecks), 0)::bigint::text FROM contributions) AS sum_resv
    `)).rows[0];
    const raceHolder = await pool.connect();
    try {
        await raceHolder.query('BEGIN');
        await raceHolder.query("SELECT pg_advisory_xact_lock(hashtext('expense_idem:conc-first-write-exp'))");
        const raceLock = (await raceHolder.query(`
            SELECT classid, objid, objsubid FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted = TRUE
        `)).rows[0];
        const racePayload = {
            settlement_id: 'sloboda-pilot',
            purpose: 'r4-replay',
            title: 'Concurrent First Write Exp',
            category: 'equipment',
            amount_kopecks: 10000,
            mark_paid: false,
            idempotency_key: 'conc-first-write-exp',
        };
        const pA = coreStore.createAndAllocateExpense(racePayload, replayAdminId);
        const pB = coreStore.createAndAllocateExpense(racePayload, replayAdminId);

        let bothWaiting = false;
        const raceDeadline = Date.now() + 5000;
        while (Date.now() < raceDeadline) {
            const waiters = (await pool.query(
                `SELECT pid FROM pg_locks
                 WHERE locktype = 'advisory'
                   AND classid = $1 AND objid = $2 AND objsubid = $3
                   AND granted = FALSE`,
                [raceLock.classid, raceLock.objid, raceLock.objsubid]
            )).rows;
            if (waiters.length >= 2) {
                bothWaiting = true;
                break;
            }
            await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(bothWaiting, true, 'Both first-write contenders must be waiting on the advisory lock before release');
        await raceHolder.query('COMMIT');
        const [rA, rB] = await Promise.all([pA, pB]);
        assert.equal(rA.expense.id, rB.expense.id, 'Concurrent first-write must create exactly one expense');
        assert.equal([rA.idempotent_replay, rB.idempotent_replay].filter(Boolean).length, 1, 'Exactly one contender must be replay');
    } finally {
        await raceHolder.query('ROLLBACK').catch(() => {});
        raceHolder.release();
    }
    const afterRaceTotals = (await pool.query(`
        SELECT
            (SELECT COUNT(*)::int FROM ledger_expenses) AS expenses_count,
            (SELECT COUNT(*)::int FROM expense_allocations) AS allocations_count,
            (SELECT COUNT(*)::int FROM ledger_postings) AS postings_count,
            (SELECT COALESCE(SUM(available_kopecks), 0)::bigint::text FROM contributions) AS sum_avail,
            (SELECT COALESCE(SUM(reserved_kopecks), 0)::bigint::text FROM contributions) AS sum_resv
    `)).rows[0];
    assert.equal(afterRaceTotals.expenses_count, beforeRaceTotals.expenses_count + 1, 'Exactly one persisted expense row must be created');
    assert.equal(afterRaceTotals.allocations_count, beforeRaceTotals.allocations_count + 1, 'Exactly one allocation row must be created');
    assert.equal(afterRaceTotals.postings_count, beforeRaceTotals.postings_count + 1, 'Exactly one reserve posting row must be created');
    assert.equal(BigInt(afterRaceTotals.sum_avail), BigInt(beforeRaceTotals.sum_avail) - 10000n, 'Available balance must decrease by exactly 10000');
    assert.equal(BigInt(afterRaceTotals.sum_resv), BigInt(beforeRaceTotals.sum_resv) + 10000n, 'Reserved balance must increase by exactly 10000');

    // Final read-only preflight reconciliation BEFORE any gate-refresh write
    const finalReadOnlyCli = runPreflightCli();
    assert.equal(finalReadOnlyCli.exitCode, 0, 'Final read-only preflight reconciliation must exit 0');
    assert.equal(finalReadOnlyCli.json.schema.schema_state, 'INSTALLED_R4');
    assert.equal(finalReadOnlyCli.json.financial.ok, true);
    assert.equal(finalReadOnlyCli.json.financial.discrepancies.length, 0);
    const finalGate = await coreStore.revalidateLedgerIntegrity();
    assert.equal(finalGate.is_blocked, false);
    console.log('PASS [R5] SLB-R4-01, SLB-R4-03, SLB-R3-01, SLB-R3-04 all invariants verified');

    // =========================================================================
    // [8/8] Clean up pools
    // =========================================================================
    console.log('=== [8/8] Clean up pools ===');
    await pool.end();
    if (db.pool && typeof db.pool.end === 'function') {
        await db.pool.end();
    }
    console.log('ALL_PG_CORE_INVARIANTS_PASSED');
}

run().catch(async (err) => {
    console.error('PG_VERIFY_FAILED:', err);
    try { await pool.end(); } catch (_) {}
    process.exit(1);
});
