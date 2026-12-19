"use client";

import { useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Wifi, Upload, AlertTriangle } from "lucide-react";
import { t } from "@/i18n";

interface FieldSettingsProps {
  open: boolean;
  onClose: () => void;
  fieldId: string;
  farmId: string;
}

export function FieldSettings({ open, onClose, fieldId, farmId }: FieldSettingsProps) {
  const utils = trpc.useUtils();

  // Fetch field with gateway meta
  const { data: field } = trpc.irrigationField.getAllByFarm.useQuery(
    { farmId },
    { enabled: open, refetchInterval: 30000 }
  );
  const currentField = field?.find((f) => f.id === fieldId);

  const [wifiSsid, setWifiSsid] = useState("");
  const [wifiPassword, setWifiPassword] = useState("");

  // Mutations
  const updateWifi = trpc.irrigationField.updateGatewayWifi.useMutation({
    onSuccess: () => {
      utils.irrigationField.getAllByFarm.invalidate();
    },
  });

  const pushMeta = trpc.irrigationField.pushGatewayMeta.useMutation({
    onSuccess: () => {
      utils.irrigationField.getAllByFarm.invalidate();
    },
  });

  const hasGateway = currentField?.mcuCount && currentField.mcuCount > 0;

  // Handle dialog open/close - reset form when opening
  const handleOpen = () => {
    if (currentField) {
      setWifiSsid(currentField.gatewayWifiSsid ?? "");
      setWifiPassword("");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); else handleOpen(); }}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="text-[16px] font-semibold">
            {t("data.fields.settings.title")}
          </DialogTitle>
        </DialogHeader>

        {!hasGateway ? (
          <div className="flex flex-col items-center gap-4 py-8 text-center">
            <Wifi className="h-12 w-12 text-muted-foreground" />
            <p className="text-[14px] text-muted-foreground">
              {t("data.fields.settings.gatewayNotSet")}
            </p>
            <p className="text-[12px] text-muted-foreground">
              {t("data.fields.settings.addGatewayHint")}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-4 py-2">
            {/* Gateway info */}
            <div className="p-3 rounded-lg border border-border bg-canvas/50">
              <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
                <Wifi className="h-4 w-4" />
                <span className="font-medium">{t("data.fields.settings.gateway")}</span>
                <Badge className="bg-[#E6F7ED] text-[#2D8653]">
                  {t("data.fields.settings.gateway")}
                </Badge>
              </div>
              <div className="flex items-center gap-2 mt-2 text-[12px]">
                <span className="text-muted-foreground">{t("data.fields.settings.metaVersion")}:</span>
                <span className="font-mono">
                  v{currentField?.gatewayMetaVersion ?? 0}
                </span>
                {currentField && currentField.gatewayReportedMetaVersion != null && (
                  <Badge
                    className={
                      currentField.gatewayReportedMetaVersion >= (currentField.gatewayMetaVersion ?? 0)
                        ? "bg-[#4CAF7D] text-white"
                        : "bg-[#E0A800] text-white"
                    }
                  >
                    {currentField.gatewayReportedMetaVersion >= (currentField.gatewayMetaVersion ?? 0)
                      ? t("data.fields.settings.metaSynced")
                      : t("data.fields.settings.metaPending")}
                  </Badge>
                )}
              </div>
            </div>

            {/* Wi-Fi form */}
            <div className="p-3 rounded-lg border border-border bg-canvas/50">
              <p className="text-[10px] font-semibold tracking-widest text-muted-foreground uppercase mb-3">
                {t("data.fields.settings.network")}
              </p>

              <div className="flex flex-col gap-1.5">
                <Label className="text-[12px] text-muted-foreground">
                  {t("data.fields.settings.wifiSsid")}
                </Label>
                <Input
                  value={wifiSsid}
                  onChange={(e) => setWifiSsid(e.target.value)}
                  placeholder={t("data.fields.settings.wifiSsidPlaceholder")}
                  className="border-border focus-visible:ring-primary"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <Label className="text-[12px] text-muted-foreground">
                  {t("data.fields.settings.wifiPassword")}
                </Label>
                <Input
                  type="password"
                  value={wifiPassword}
                  onChange={(e) => setWifiPassword(e.target.value)}
                  placeholder={t("data.fields.settings.wifiPasswordKeep")}
                  autoComplete="new-password"
                  className="border-border focus-visible:ring-primary"
                />
                <p className="text-[11px] text-muted-foreground">
                  {t("data.fields.settings.wifiPasswordHint")}
                </p>
              </div>

              <p className="text-[11px] text-muted-foreground">
                {t("data.fields.settings.mqttEnvHint")}
              </p>

              {/* Update Wi-Fi button */}
              <Button
                onClick={() =>
                  updateWifi.mutate({
                    fieldId,
                    wifiSsid: wifiSsid.trim() || undefined,
                    wifiPassword: wifiPassword || undefined,
                  })
                }
                disabled={updateWifi.isPending || !wifiSsid.trim()}
                className="w-full bg-primary hover:bg-primary/90 text-white gap-2"
              >
                <Wifi className="h-4 w-4" />
                {updateWifi.isPending
                  ? "Enregistrement..."
                  : t("data.fields.settings.updateWifi")}
              </Button>
            </div>

            {/* Push Meta Config */}
            <div className="p-3 rounded-lg border border-border bg-[#FEF3DC]">
              <div className="flex items-center gap-2 text-[12px] text-[#B8780E]">
                <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                <strong>{t("data.fields.settings.pushMetaWarning")}</strong>
              </div>
              <p className="text-[11px] text-muted-foreground mt-2">
                {t("data.fields.settings.pushMetaMessage")}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {t("data.fields.settings.pushMetaPrivilege")}
              </p>

              {pushMeta.error && (
                <p className="text-[12px] text-[#D95F5F] mt-2">
                  {pushMeta.error.message}
                </p>
              )}

              <Button
                onClick={() => pushMeta.mutate({ fieldId })}
                disabled={pushMeta.isPending || !currentField?.gatewayWifiSsid}
                className="w-full bg-[#E89B2D] hover:bg-[#D4881B] text-white gap-2 mt-2"
              >
                <Upload className={`h-4 w-4 ${pushMeta.isPending ? "animate-spin" : ""}`} />
                {pushMeta.isPending
                  ? t("data.fields.settings.pushMetaSending")
                  : t("data.fields.settings.pushMetaConfirm")}
              </Button>
            </div>
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            onClick={onClose}
            className="border-border"
          >
            {t("common.cancel")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}