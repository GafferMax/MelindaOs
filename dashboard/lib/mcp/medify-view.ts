import type {
  MedifyBed,
  MedifyDiagnostics,
  MedifyFinance,
  MedifyIgd,
  MedifyIgdMix,
  MedifyInpatient,
  MedifyInpatientMix,
  MedifyOutpatient,
  MedifyPatients,
  MedifyPharmacy,
  MedifySatusehat,
  MedifyStaff,
} from "../medify/medify-snapshot-contract";
import type { MedifySection } from "./agents";

/** The fields `baca_medify` reads. Provenance and run metadata stay on the server. */
export type MedifyReadable = {
  date: string;
  bed: MedifyBed | null;
  outpatient: MedifyOutpatient | null;
  igd: MedifyIgd | null;
  inpatient: MedifyInpatient | null;
  finance: MedifyFinance | null;
  inpatientMix?: MedifyInpatientMix | null;
  igdMix?: MedifyIgdMix | null;
  diagnostics?: MedifyDiagnostics | null;
  pharmacy?: MedifyPharmacy | null;
  staff?: MedifyStaff | null;
  satusehat?: MedifySatusehat | null;
  patients?: MedifyPatients | null;
};

const STALE_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Aggregate view for one agent profile. Sections the profile does not list are omitted entirely, including payer mixes that
 * live inside an otherwise allowed feed. Named DPJP rows are never included. Counts of 1 stay counts: small-cell
 * suppression is not applied here.
 */
export function projectMedifyForAgent(
  snapshot: MedifyReadable,
  sections: readonly MedifySection[],
  receivedAt: string | null,
  now: Date,
): Record<string, unknown> {
  const allowed = new Set(sections);
  const view: Record<string, unknown> = { tanggal_data: snapshot.date, bagian: [...sections], ...freshness(receivedAt, now) };

  if (allowed.has("bed")) {
    view.tempat_tidur = snapshot.bed
      ? { diamati: snapshot.bed.observedAt, ruang: snapshot.bed.wards.map((ward) => ({ ruang: ward.ward, kelas: ward.kelas, terisi: ward.occupied, kapasitas: ward.capacity })) }
      : null;
  }
  if (allowed.has("outpatient")) {
    const outpatient = snapshot.outpatient;
    view.rawat_jalan = outpatient
      ? {
          diamati: outpatient.observedAt,
          periode: [outpatient.periodStart, outpatient.periodEnd],
          kunjungan_hari_ini: outpatient.visitsToday,
          harian: outpatient.daily,
          per_klinik: outpatient.byClinic,
          pasien_baru: outpatient.newPatients,
          pasien_lama: outpatient.returningPatients,
        }
      : null;
  }
  if (allowed.has("igd_visits")) {
    const igd = snapshot.igd;
    view.igd = igd ? { diamati: igd.observedAt, kunjungan_hari_ini: igd.visitsToday, harian: igd.daily } : null;
  }
  if (allowed.has("igd_diagnoses")) {
    view.diagnosis_igd = snapshot.igd ? snapshot.igd.topDiagnoses : null;
  }
  if (allowed.has("inpatient")) {
    const inpatient = snapshot.inpatient;
    const mix = snapshot.inpatientMix;
    view.rawat_inap = inpatient ? { diamati: inpatient.observedAt, harian: inpatient.daily, bulanan: inpatient.monthly } : null;
    view.bauran_rawat_inap = mix
      ? {
          diamati: mix.observedAt,
          periode: [mix.periodStart, mix.periodEnd],
          diagnosis: mix.topDiagnoses,
          per_ruang: mix.byWard,
          per_status: mix.byStatus,
          per_jenis_kelamin: mix.byGender,
        }
      : null;
  }
  if (allowed.has("inpatient_indicators")) {
    view.indikator_rawat_inap = snapshot.inpatient
      ? snapshot.inpatient.monthly.map((month) => ({ bulan: month.month, bor: month.bor, toi: month.toi, bto: month.bto, ndr: month.ndr, gdr: month.gdr }))
      : null;
  }
  if (allowed.has("diagnostics")) {
    view.penunjang = snapshot.diagnostics ?? null;
  }
  if (allowed.has("finance")) view.keuangan = snapshot.finance ?? null;
  if (allowed.has("pharmacy")) view.farmasi = snapshot.pharmacy ?? null;
  if (allowed.has("staff")) view.kepegawaian = snapshot.staff ?? null;
  if (allowed.has("satusehat")) view.satusehat = snapshot.satusehat ?? null;
  if (allowed.has("patients")) {
    const patients = snapshot.patients;
    view.pasien = patients
      ? {
          diamati: patients.observedAt,
          terdaftar: patients.total,
          baru_hari_ini: patients.newToday,
          transaksi_hari_ini: patients.transactionsToday,
          kunjungan_bulanan: patients.monthlyVisits,
          baru_bulanan: patients.newMonthly,
        }
      : null;
  }
  if (allowed.has("payer")) {
    const payer = {
      ...(snapshot.outpatient ? { rawat_jalan: snapshot.outpatient.byPayer } : {}),
      ...(snapshot.inpatientMix ? { rawat_inap: snapshot.inpatientMix.byPayer } : {}),
      ...(snapshot.igdMix ? { igd: snapshot.igdMix.byPayer } : {}),
      ...(snapshot.patients ? { pasien: snapshot.patients.byPayer } : {}),
    };
    view.payer = Object.keys(payer).length > 0 ? payer : null;
  }
  return view;
}

function freshness(receivedAt: string | null, now: Date): { segar: boolean; catatan?: string } {
  const age = receivedAt ? now.getTime() - Date.parse(receivedAt) : Number.POSITIVE_INFINITY;
  const segar = Number.isFinite(age) && age <= STALE_MS && age >= -CLOCK_SKEW_MS;
  return segar ? { segar } : { segar, catatan: "Data lebih dari 24 jam: tidak segar." };
}
