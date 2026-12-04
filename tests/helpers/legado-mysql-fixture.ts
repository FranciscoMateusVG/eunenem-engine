/**
 * Synthetic EuNeném 1.0 MySQL fixture (aperture-gjx7j). DDL mirrors the
 * legacy Drizzle schema (`src/db/schema/*` in EuNenem/eunenem) for the columns
 * the importer reads; every row is invented — never real data.
 *
 * Profiles and what they exercise (§5 of the sunset plan):
 *   101 nova: two available payments, never requested
 *   102 antiga: confirmed request (2 items), amount = Σ nets, fee 367
 *   103 antiga `transfered` + nova `transferred` — history only
 *   104 nova: awaiting payment (1), awaiting release (2) in 2026 (counted) and
 *       in 2023 (shown as "antigo", not counted), refunded (6)
 *   105 nova: request status unknown
 *   106 nova: partially paid item (amount_paid > 0) on open request
 *   107 antiga: one payment linked to two requests
 *   108 no bank account, one available payment (must NOT block)
 *   109 same provider id in both families (cross-family duplicate)
 *   110 antiga: request fee sentinel −1 (divergent)
 * Numeric ids collide on purpose across families (antiga 1 vs nova 1).
 * Gifts (aperture-2ttnw): antiga via wishlists_id → products, via
 * list_product_id → list_products → products, or the `products` JSON; nova via
 * the `products` JSON. Login e-mail = users.username via persons (108 has none).
 */
import type { Connection } from 'mysql2/promise';

export const LEGADO_MYSQL_DDL = [
  `CREATE TABLE users (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, username varchar(100) UNIQUE, valid tinyint NOT NULL DEFAULT 1)`,
  `CREATE TABLE persons (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, users_id int NOT NULL)`,
  `CREATE TABLE products (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, what varchar(200), profiles_id int NOT NULL DEFAULT 0)`,
  `CREATE TABLE list_products (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, list_id int NOT NULL DEFAULT 0, product_id int NOT NULL)`,
  `CREATE TABLE profiles (
    id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name varchar(100), parent_name varchar(255), parent_last_name varchar(255),
    persons_id int NOT NULL DEFAULT 0, transaction_fee float NOT NULL DEFAULT 0.1
  )`,
  `CREATE TABLE bank_accounts (
    bank_account_id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
    agencia varchar(25) NOT NULL, agencia_dv varchar(3), bank_code_fk int NOT NULL,
    conta varchar(25) NOT NULL, conta_dv varchar(3), date_created datetime NOT NULL, date_modified datetime NOT NULL,
    document_number varchar(15) NOT NULL, legal_name varchar(256) NOT NULL, profile_id_fk int NOT NULL UNIQUE,
    telephone varchar(25) NOT NULL, type varchar(25) NOT NULL DEFAULT 'conta_corrente'
  )`,
  `CREATE TABLE wishlist_payments (
    id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
    pagseguro_price float, pagseguro_tax float, date_created datetime, date_modified datetime, email varchar(100),
    eunenem_fee float NOT NULL, expectedLiquidPayment float NOT NULL DEFAULT 0, marked_received tinyint NOT NULL DEFAULT 0,
    name varchar(100), pagarme_id bigint NOT NULL DEFAULT 0, paid_amount int NOT NULL DEFAULT -1,
    payment_fixed_cost int NOT NULL DEFAULT -1, pagseguro_status int, payment_type varchar(15) NOT NULL DEFAULT 'unknown',
    payment_variable_cost int NOT NULL DEFAULT -1, price float, profiles_id int, stripe_order_id varchar(68) UNIQUE,
    transaction_salt varchar(65) NOT NULL DEFAULT '', products json, wishlists_id int, list_product_id int
  )`,
  `CREATE TABLE withdraw_requests (
    withdraw_id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
    amount int NOT NULL, withdraw_created datetime NOT NULL, fee int NOT NULL DEFAULT 0, withdraw_modified datetime NOT NULL,
    pagarme_id int NOT NULL DEFAULT 0, platform varchar(20) NOT NULL, profile_fk int NOT NULL, status varchar(20) NOT NULL,
    stripe_order_id varchar(68) UNIQUE, type varchar(36)
  )`,
  `CREATE TABLE withdraw_request_items (
    wishlist_payment_fk int NOT NULL, withdraw_fk int NOT NULL
  )`,
  `CREATE TABLE new_withdraw_requests (
    id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
    amount int NOT NULL, date_created datetime NOT NULL, date_modified datetime NOT NULL, fee int NOT NULL DEFAULT 0,
    operation_id varchar(36), platform varchar(20) NOT NULL, profile_id int NOT NULL, status varchar(20) NOT NULL
  )`,
  `CREATE TABLE new_wishlist_payments (
    id int NOT NULL AUTO_INCREMENT PRIMARY KEY,
    amount_paid int NOT NULL DEFAULT -1, credit_card_fixed_fee float, credit_card_variable_fee float,
    date_created datetime, date_modified datetime, email varchar(100), eunenem_fee float NOT NULL,
    expectedLiquidPayment float NOT NULL DEFAULT 0, gateway_fixed_fee int NOT NULL DEFAULT -1,
    gateway_variable_fee int NOT NULL DEFAULT -1, is_received tinyint NOT NULL DEFAULT 0, name varchar(100),
    payment_status int, payment_type varchar(15) NOT NULL DEFAULT 'unknown', price float, profile_id int NOT NULL,
    stripe_order_id varchar(68) UNIQUE, withdraw_id int, products json
  )`,
];

const D = "'2025-03-10 14:30:00'";

export const LEGADO_MYSQL_SEED = [
  `INSERT INTO profiles (id, name, parent_name, parent_last_name) VALUES
    (101, 'Bebê Alfa', 'Mãe', 'Alfa'), (102, 'Bebê Beta', 'Mãe', 'Beta'), (103, 'Bebê Gama', 'Mãe', 'Gama'),
    (104, 'Bebê Delta', 'Mãe', 'Delta'), (105, 'Bebê Épsilon', 'Mãe', 'Epsilon'), (106, 'Bebê Zeta', 'Mãe', 'Zeta'),
    (107, 'Bebê Eta', 'Mãe', 'Eta'), (108, 'Bebê Teta', 'Mãe', 'Teta'), (109, 'Bebê Iota', 'Mãe', 'Iota'),
    (110, 'Bebê Capa', 'Mãe', 'Capa')`,
  // Login e-mails (users.username) through persons; 108 points at no person.
  `INSERT INTO users (id, username) SELECT id + 900, CONCAT('mae', id, '@example.test') FROM profiles WHERE id <> 101`,
  `INSERT INTO users (id, username) VALUES (1001, 'Mae.Alfa@Example.TEST')`,
  `INSERT INTO persons (id, users_id) SELECT id + 500, id + 900 FROM profiles WHERE id <> 108`,
  `UPDATE profiles SET persons_id = id + 500 WHERE id <> 108`,
  `INSERT INTO products (id, what) VALUES (71, 'Carrinho de passeio'), (72, 'Banheira dobrável')`,
  `INSERT INTO list_products (id, product_id) VALUES (81, 72)`,
  // Synthetic CPF-shaped document numbers (000.000.000-xx are not issued).
  `INSERT INTO bank_accounts (agencia, bank_code_fk, conta, conta_dv, date_created, date_modified, document_number, legal_name, profile_id_fk, telephone)
    SELECT '0001', 77, CONCAT('12', id), '9', ${D}, ${D}, CONCAT('000000000', LPAD(id - 100, 2, '0')), CONCAT('Titular ', id), id, '11900000000'
    FROM profiles WHERE id <> 108`,
  // antiga — ids 1..
  `INSERT INTO wishlist_payments (id, date_created, eunenem_fee, expectedLiquidPayment, paid_amount, pagseguro_status, payment_type, price, profiles_id, stripe_order_id, pagseguro_price) VALUES
    (1, ${D}, 5, 45, -1, 4, 'pix', 50, 102, NULL, NULL),
    (2, ${D}, 3.879, 0, -1, 4, 'pix', 38.79, 102, NULL, NULL),
    (3, ${D}, 10, 90, -1, 4, 'pix', 100, 103, NULL, NULL),
    (4, ${D}, 2, 18, -1, 4, 'pix', 20, 107, NULL, NULL),
    (5, ${D}, 3, 27, -1, 4, 'pix', 30, 109, 'pi_dup_109', NULL),
    (6, ${D}, 1.505, 0, -1, 4, 'credit_card', 15.05, 110, NULL, 1.2)`,
  `UPDATE wishlist_payments SET wishlists_id = 71, name = 'Tia Joana' WHERE id = 1`,
  `UPDATE wishlist_payments SET list_product_id = 81, name = '  ' WHERE id = 2`,
  `UPDATE wishlist_payments SET products = '[{"productId":"5","quantity":1,"name":"Kit berço"}]', wishlists_id = 71 WHERE id = 3`,
  `INSERT INTO withdraw_requests (withdraw_id, amount, withdraw_created, withdraw_modified, fee, platform, profile_fk, status) VALUES
    (1, 7991, ${D}, ${D}, 367, 'none', 102, 'confirmed'),
    (2, 9000, ${D}, ${D}, 367, 'inter', 103, 'transfered'),
    (3, 1800, ${D}, ${D}, 367, 'none', 107, 'confirmed'),
    (4, 1800, ${D}, ${D}, 367, 'none', 107, 'confirmed'),
    (5, 1189, ${D}, ${D}, -1, 'none', 110, 'confirmed')`,
  // req 1: 4500 + (3879 − 388) = 7991. req 5: card 1505 − 151 − 45 − 120 = 1189 (only the fee diverges).
  `INSERT INTO withdraw_request_items (wishlist_payment_fk, withdraw_fk) VALUES (1, 1), (2, 1), (3, 2), (4, 3), (4, 4), (6, 5)`,
  // nova — ids 1.. (collide with antiga on purpose)
  `INSERT INTO new_withdraw_requests (id, amount, date_created, date_modified, fee, platform, profile_id, status) VALUES
    (1, 6000, ${D}, ${D}, 367, 'inter', 103, 'transferred'),
    (2, 4000, ${D}, ${D}, 367, 'none', 105, 'unknown'),
    (3, 5000, ${D}, ${D}, 367, 'none', 106, 'confirmed')`,
  `INSERT INTO new_wishlist_payments (id, amount_paid, date_created, eunenem_fee, expectedLiquidPayment, payment_status, payment_type, price, profile_id, stripe_order_id, withdraw_id) VALUES
    (1, -1, ${D}, 3, 27, 4, 'pix', 30, 101, NULL, NULL),
    (2, -1, ${D}, 5, 45, 4, 'credit_card', 50, 101, NULL, NULL),
    (3, -1, ${D}, 6, 60, 4, 'pix', 66.67, 103, NULL, 1),
    (4, -1, ${D}, 1, 9, 1, 'pix', 10, 104, NULL, NULL),
    (5, -1, ${D}, 1, 9, 2, 'pix', 10, 104, NULL, NULL),
    (6, -1, ${D}, 1, 9, 6, 'pix', 10, 104, NULL, NULL),
    (7, -1, ${D}, 4, 40, 4, 'pix', 44.44, 105, NULL, 2),
    (8, 2000, ${D}, 5, 50, 4, 'pix', 55.55, 106, NULL, 3),
    (9, -1, ${D}, 1, 12.34, 4, 'pix', 13.71, 108, NULL, NULL),
    (10, -1, ${D}, 3, 27, 4, 'pix', 30, 109, 'pi_dup_109', NULL),
    (12, -1, '2023-08-20 09:00:00', 2, 18, 2, 'pix', 20, 104, NULL, NULL)`,
  `UPDATE new_wishlist_payments SET date_created = '2026-02-10 14:30:00' WHERE id = 5`,
  `UPDATE new_wishlist_payments SET name = 'Vovó Rita',
    products = '[{"productId":"9","quantity":2,"name":"Fralda P"},{"productId":"10","quantity":1,"name":"Body"}]' WHERE id = 1`,
];

/** Expected saldo (cents) per profile after import, derived by hand from the seed. */
export const SALDO_ESPERADO: Record<number, { saldo: number; emRevisao: boolean }> = {
  101: { saldo: 2700 + 4500, emRevisao: false },
  102: { saldo: 7991 - 367, emRevisao: false },
  103: { saldo: 0, emRevisao: false },
  // Awaiting release from 2026-02 counts (REGRA_AGUARDANDO_LIBERACAO); the 2023 one does not.
  104: { saldo: 900, emRevisao: false },
  105: { saldo: 0, emRevisao: true },
  106: { saldo: 0, emRevisao: true },
  107: { saldo: 0, emRevisao: true },
  108: { saldo: 1234, emRevisao: false },
  109: { saldo: 0, emRevisao: true },
  110: { saldo: 0, emRevisao: true },
};

export async function seedLegadoMysql(conn: Connection): Promise<void> {
  for (const stmt of [...LEGADO_MYSQL_DDL, ...LEGADO_MYSQL_SEED]) await conn.query(stmt);
}
