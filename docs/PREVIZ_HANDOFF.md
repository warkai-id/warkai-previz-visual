# Aturan handoff JSON ke video previz

Panduan untuk koordinator produksi dan agent previz. Contoh di bawah memakai profil seri Akram & GIKA untuk menjelaskan gerak marker, cut, dan efek. Gunakan setelan durasi, rasio, dan ukuran yang ditetapkan masing-masing paket.

## Input dan pembagian kerja

| Peran | Tanggung jawab |
|---|---|
| Inara | Menyiapkan JSON, memperjelas gerak manusia di Prompt Core, dan memperbaiki sumber jika review menemukan selisih. |
| Pak Roby | Menyerahkan file dan SHA-256 yang tepat ke agent Antigravity, mencocokkan status serta mengembalikan bukti review ke Inara dan Ardi. |
| Agent Antigravity | Mengimpor JSON, merender blockout lokal, memeriksa video terhadap input dan contoh, lalu menyerahkan output serta catatan QC. |
| Ardi | Menyetujui masing-masing video previz. File yang disetujui baru diikat sebagai referensi video episode. |

Ambil JSON yang sudah disetujui dari paket produksi yang diberikan pemilik proyek. Di dalam tiap file, `scene` memuat denah, properti, aktor, dan kamera. `renderGuide` memuat aturan marker, output, gerak dan cue prop serta efek. Skema handoff `pill-previs` v2 dan `renderGuide` berbeda dari [format proyek native Warkai](PROJECT_FORMAT.md). Jika renderer menerima format lain, petakan field melalui adapter dan periksa hasilnya. Dukungan impor langsung untuk format handoff ini belum diverifikasi. Laporkan fitur yang belum bisa dipenuhi dengan episode, shot, timecode, dan bukti frame.


## Bentuk dan gerak pill

Pakai video acuan dari pemilik proyek untuk meninjau gaya marker dan kualitas pergeseran. Simpan paket episode, media acuan, dan hasil render di penyimpanan proyek.

- Render Akram **1,10 m** dan GIKA **0,70 m** dari dasar kapsul ke puncak. Bentuk masing-masing satu kapsul tegak dengan satu garis warna. Ambil jari-jari, warna, dan posisi garis dari `renderGuide.markers`. Hanya render ID yang terdaftar di sana. Tante pada EP01 tetap di luar gambar.
- Gunakan `scene.actors[].path`. Format tiap mark adalah `detik:x,z,y,yaw` dalam koordinat dunia. Misalnya `3:-1.45,0.75,0,90` berarti detik 3 pada x=-1,45 m, z=+0,75 m, y=0 m. Pakai waktu detik penuh pada jalur aktor. Normalisasi sekali jika renderer internal meminta rentang 0–1, dengan membagi waktu dengan durasi episode.
- Antara marks, interpolasikan x dan z per frame memakai kurva kubik monoton yang melewati marks dan menyambung kecepatan di tiap sambungan. Posisi yang berulang berarti tahan posisi. Dasar kapsul **y=0** sepanjang video. Pindahkan seluruh kapsul seperti marker yang bergeser mengikuti lantai, dengan ukuran tetap. Hilangkan tangan, kaki, kepala terpisah, wajah, sendi, langkah, bobbing, lompatan, perubahan skala, serta rotasi tubuh dari `yaw`.
- Pindah konfigurasi kamera hanya pada batas shot. Di antara cut, posisi aktor, properti dan efek tetap dihitung pada jam episode yang sama. Pergantian kamera tidak me-reset mark atau gerak aktor.

## Kamera, timeline dan ekspor

1. Gunakan `scene.shots[].cam.k` sebagai sumber kamera. `u` adalah waktu **lokal shot** yang sudah dinormalisasi. `p` dan `t` adalah posisi dan titik pandang dalam meter dengan urutan `[x,y,z]`. `mm` adalah panjang fokus lensa dan `rl` adalah roll dalam derajat jika ada. Waktu key kamera pada jam episode adalah waktu awal shot ditambah `u × dur`.
2. Jaga framing vertikal, orientasi layar dan fokus sesuai kamera serta catatan shot. Terapkan `flipHorizontalAtExport` tepat sekali jika sistem koordinat render memerlukannya untuk mencapai orientasi referensi yang tercatat. JSON R03 meminta flip untuk EP01 dan EP02 pada pipeline acuan. EP03 tidak memakai flip. Periksa sisi layar secara visual sebelum menyerahkan.
3. Keluarkan **satu MP4 9:16 per episode, 432 × 768, 30 fps, 900 frame, 30,000 detik**, sesuai `renderGuide.output`. Frame ditulis 0 sampai 899. Sampel penutup untuk review memakai frame 899. Detik 30 adalah batas akhir eksklusif. Gunakan keluaran bersih untuk referensi video. Taruh timecode, label shot, dan top view di bukti QC terpisah.

| Episode | Shot dan batas yang harus terlihat | Cue prop dan efek yang harus terlihat |
|---|---|---|
| EP01 | `v01–v06`. Cut 3, 7, 10, 17, 21 dtk, frame 90, 210, 300, 510, 630. Pill Akram dan GIKA berada di luar sampai beat izin selesai. | Pesawat terlihat di meja pada pembuka. Cue angkat 23,8–25 dtk, lalu penyesuaian sayap 25,15–25,85 dtk. Meja kosong setelah pesawat berpindah, kapsul tetap menapak. |
| EP02 | `c01–c06`. Cut 3, 6, 11, 17, 23 dtk, frame 90, 180, 330, 510, 690. Akram bergeser lewat belakang meja. Senter tetap di sisi kiri dalam komposisi prop. | Pusat globe dan senter tetap. Tanda merah tunggal ikut rotasi globe: gelap sekitar 6,7 dtk, terang 10,1 dtk, kembali gelap 13,22 dtk, terang lagi 15,1 dtk. |
| EP03 | `fpv01`. Satu take 0–30 dtk tanpa cut. Kamera FPV mendahului kedua pill dan menatap balik. Akram menunggu, bergeser kembali, lalu keduanya melewati finish bersama. | Jejak cahaya dan debu muncul 4,10–6,80 dtk dan surut 28,55–29,55 dtk. Pagar, pohon, halaman, dan garis finish menetap. |

Gerak benda mengikuti `renderGuide.propAndEffectTracks`. Untuk transfer di EP01, `carryOffsetXYZm` menyatakan posisi x/z relatif terhadap mark Akram dengan y dunia absolut. Gerak kecil pesawat tetap berasal dari cue prop. Gerak tangan, ekspresi, langkah, dan pegangan dalam film berasal dari master visual dan arahan Prompt Core yang disimpan di `renderGuide.generationPrompt`.

## Berkas yang dikembalikan agent

Simpan lokal di `05_PREVIZ_REVIEW/` masing-masing pack.

| Berkas | Isi |
|---|---|
| `EP0x_PREVIZ_PILL_R03.mp4` | Video previz utuh untuk review. |
| `EP0x_PREVIZ_PILL_R03_QC.md` | Nama dan hash JSON input, renderer yang dipakai, hasil metadata video, cut dan timecode bukti, serta perbandingan bentuk dan gerak pill dengan video contoh. |
| `EP0x_PREVIZ_PILL_R03_FRAMES.jpg` | Frame awal, frame di kedua sisi cut, frame tanda aksi pada tabel, dan frame akhir. Untuk EP03, gunakan frame fase awal, fantasi, kembali, dan finish. |

Untuk QC gerak, lihat pemutaran penuh pada kecepatan normal lalu cek frame di sekitar keyframe dan cut. Posisi di antaranya harus terbaca sebagai pergeseran kontinu. Cek ground contact, tinggi, jalur prop, sisi layar serta urutan aksi. Laporkan perbedaan jika video contoh belum dapat diputar atau pemeriksaan visual belum lengkap.

## Status produksi

- **JSON_READY_FOR_PREVIZ_AGENT**. Input lolos pemeriksaan statis. Agent memvalidasi impor dan merender.
- **PREVIZ REVIEW**. Agent telah mengembalikan video dan QC untuk penilaian.
- **PREVIZ APPROVED**. Ardi telah ACC file yang tepat per episode.
- **PROMPT READY**. Video ACC dan aset aktual telah terikat pada slot referensi episode. Pastikan provider yang dipilih menerima kombinasi referensi, prompt, rasio 9:16, dan satu generasi 30 detik sebelum submit.

Paket yang masih menunggu approval previz memakai `generationPrompt.status: HOLD_PENDING_PREVIZ_REVIEW`.
