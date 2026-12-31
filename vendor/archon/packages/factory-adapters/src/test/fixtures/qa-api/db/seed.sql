-- Seeded test accounts only; no production data.
CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE invoices (id INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), cents INTEGER NOT NULL);
INSERT INTO accounts VALUES ('alice', 'Alice Test'), ('bob', 'Bob Test');
INSERT INTO invoices (account, cents) VALUES ('alice', 2500), ('alice', 1000), ('bob', 9900);
