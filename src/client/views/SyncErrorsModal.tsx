import { ipcRenderer } from "electron"
import React, { FC, useState } from "react"
import { useTranslation } from "react-i18next"
import { breakableString, SyncErrorItem } from "../../util"
import { Modal } from "../components/Modal"

function formatTechnicalReport(errors: SyncErrorItem[]): string {
  return errors
    .map((err, i) => {
      const meta = [
        `#${i + 1} [${err.scope}]`,
        err.course ? `Course: ${err.course}` : undefined,
        err.file ? `File: ${err.file}` : undefined,
        err.statusCode !== undefined ? `HTTP: ${err.statusCode}` : undefined,
        err.code ? `Code: ${err.code}` : undefined,
        `Message: ${err.message}`,
      ].filter(Boolean)
      return err.stack ? `${meta.join("\n")}\n${err.stack}` : meta.join("\n")
    })
    .join("\n\n---\n\n")
}

export const SyncErrorsModal: FC<{
  onClose: () => void
  errors: SyncErrorItem[]
}> = props => {
  const { t } = useTranslation("client", { keyPrefix: "syncErrors" })
  const [copied, setCopied] = useState(false)

  const technicalReport = formatTechnicalReport(props.errors)

  return (
    <Modal
      title={t("title", { count: props.errors.length })}
      onClose={() => props.onClose()}
    >
      <div className="sync-errors-modal">
        <div className="sync-errors-list">
          {props.errors.map((err, i) => (
            <div className="sync-error-item" key={`sync-error-${i}`}>
              <div className="sync-error-header">
                <span className="sync-error-badge">
                  {t(`scope.${err.scope}`)}
                </span>
                {err.course ? (
                  <span className="sync-error-course">{err.course}</span>
                ) : undefined}
              </div>
              {err.file ? (
                <div className="sync-error-file">
                  {breakableString(err.file)}
                </div>
              ) : undefined}
              <div className="sync-error-message">{err.message}</div>
            </div>
          ))}
        </div>

        <details className="sync-errors-technical">
          <summary>{t("technicalDetails")}</summary>
          <pre>{technicalReport}</pre>
        </details>

        <div className="sync-errors-actions">
          <button
            className="discard-button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(technicalReport)
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              } catch {
                setCopied(false)
              }
            }}
          >
            {copied ? t("copied") : t("copyDetails")}
          </button>
          <button
            className="confirm-button"
            onClick={() => ipcRenderer.invoke("open-logs-folder")}
          >
            {t("openLogs")}
          </button>
        </div>
      </div>
    </Modal>
  )
}
