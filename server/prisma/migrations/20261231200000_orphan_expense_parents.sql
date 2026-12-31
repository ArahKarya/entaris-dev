-- Akun 5.12 dan 6.41 dibuat berkas SQL lama tanpa akun induk, sehingga di database hasil upgrade keduanya
-- berdiri di luar grup 5 dan 6. Database baru mendapat induknya dari seed. Hanya mengisi induk yang kosong
-- pada akun grup yang memang ada; saldo dan jurnal tidak berubah. Aman dijalankan ulang.
UPDATE accounts c
   SET "parentId" = p.id, "updatedAt" = timezone('UTC', now())
  FROM accounts p
 WHERE c."parentId" IS NULL
   AND NOT c."isGroup" AND p."isGroup"
   AND c."rootType" = p."rootType"
   AND ((c."accountNumber" = '5.12' AND p."accountNumber" = '5') OR (c."accountNumber" = '6.41' AND p."accountNumber" = '6'));
