
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "public": {
          Tables: {
            "audit_log": {
                  Row: {
                    "action": string,"actor_id": string | null,"created_at": string,"entity": string,"entity_id": string | null,"id": number,"new_data": Json | null,"old_data": Json | null,"org_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"actor_id"?: string | null,"created_at"?: string,"entity": string,"entity_id"?: string | null,"id"?: never,"new_data"?: Json | null,"old_data"?: Json | null,"org_id"?: string | null
                  }
                  Update: {
                    "action"?: string,"actor_id"?: string | null,"created_at"?: string,"entity"?: string,"entity_id"?: string | null,"id"?: never,"new_data"?: Json | null,"old_data"?: Json | null,"org_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "audit_log_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"billing_invoices": {
                  Row: {
                    "id": string,"issued_at": string,"number": string,"org_id": string,"payment_id": string,"snapshot": NonNullable<Json>,"subtotal": number,"total": number,"vat_amount": number
                  }
                  ComputedFields: never
                  Insert: {
                    "id"?: string,"issued_at"?: string,"number": string,"org_id": string,"payment_id": string,"snapshot": NonNullable<Json>,"subtotal": number,"total": number,"vat_amount": number
                  }
                  Update: {
                    "id"?: string,"issued_at"?: string,"number"?: string,"org_id"?: string,"payment_id"?: string,"snapshot"?: NonNullable<Json>,"subtotal"?: number,"total"?: number,"vat_amount"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "billing_invoices_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "billing_invoices_payment_id_org_id_fkey"
      columns: ["payment_id","org_id"]
isOneToOne: false
      referencedRelation: "billing_payments"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"billing_payments": {
                  Row: {
                    "billing_interval": Database["public"]['Enums']["billing_interval"],"client_uuid": string,"created_at": string,"created_by": string,"decided_at": string | null,"decided_by": string | null,"decided_via": string | null,"id": string,"kind": string,"method": string | null,"org_id": string,"plan_id": string,"provider": string,"provider_ref": string | null,"quote": NonNullable<Json>,"quote_expires_at": string,"receipt_path": string | null,"receipt_sha256": string | null,"reference": string | null,"reference_norm": string | null,"refund_note": string | null,"refunded_amount": number | null,"refunded_at": string | null,"reject_reason": string | null,"status": string,"submitted_at": string | null,"subtotal": number,"total": number,"updated_at": string,"vat_amount": number
                  }
                  ComputedFields: never
                  Insert: {
                    "billing_interval": Database["public"]['Enums']["billing_interval"],"client_uuid": string,"created_at"?: string,"created_by"?: string,"decided_at"?: string | null,"decided_by"?: string | null,"decided_via"?: string | null,"id"?: string,"kind": string,"method"?: string | null,"org_id": string,"plan_id": string,"provider": string,"provider_ref"?: string | null,"quote": NonNullable<Json>,"quote_expires_at": string,"receipt_path"?: string | null,"receipt_sha256"?: string | null,"reference"?: string | null,"reference_norm"?: never,"refund_note"?: string | null,"refunded_amount"?: number | null,"refunded_at"?: string | null,"reject_reason"?: string | null,"status"?: string,"submitted_at"?: string | null,"subtotal": number,"total": number,"updated_at"?: string,"vat_amount": number
                  }
                  Update: {
                    "billing_interval"?: Database["public"]['Enums']["billing_interval"],"client_uuid"?: string,"created_at"?: string,"created_by"?: string,"decided_at"?: string | null,"decided_by"?: string | null,"decided_via"?: string | null,"id"?: string,"kind"?: string,"method"?: string | null,"org_id"?: string,"plan_id"?: string,"provider"?: string,"provider_ref"?: string | null,"quote"?: NonNullable<Json>,"quote_expires_at"?: string,"receipt_path"?: string | null,"receipt_sha256"?: string | null,"reference"?: string | null,"reference_norm"?: never,"refund_note"?: string | null,"refunded_amount"?: number | null,"refunded_at"?: string | null,"reject_reason"?: string | null,"status"?: string,"submitted_at"?: string | null,"subtotal"?: number,"total"?: number,"updated_at"?: string,"vat_amount"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "billing_payments_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "billing_payments_plan_id_fkey"
      columns: ["plan_id"]
isOneToOne: false
      referencedRelation: "plans"
      referencedColumns: ["id"]
    }
                  ]
                },"cash_movements": {
                  Row: {
                    "amount": number,"approved_by": string | null,"client_created_at": string | null,"client_uuid": string,"created_at": string,"created_by": string,"id": string,"kind": string,"member_id": string,"org_id": string,"photo_path": string | null,"reason": string,"register_id": string,"shift_id": string,"store_id": string,"synced_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "amount": number,"approved_by"?: string | null,"client_created_at"?: string | null,"client_uuid": string,"created_at"?: string,"created_by": string,"id"?: string,"kind": string,"member_id": string,"org_id": string,"photo_path"?: string | null,"reason": string,"register_id": string,"shift_id": string,"store_id": string,"synced_by"?: string | null
                  }
                  Update: {
                    "amount"?: number,"approved_by"?: string | null,"client_created_at"?: string | null,"client_uuid"?: string,"created_at"?: string,"created_by"?: string,"id"?: string,"kind"?: string,"member_id"?: string,"org_id"?: string,"photo_path"?: string | null,"reason"?: string,"register_id"?: string,"shift_id"?: string,"store_id"?: string,"synced_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "cash_movements_member_id_org_id_fkey"
      columns: ["member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "cash_movements_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "cash_movements_shift_id_store_id_fkey"
      columns: ["shift_id","store_id"]
isOneToOne: false
      referencedRelation: "shifts"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "cash_movements_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"categories": {
                  Row: {
                    "created_at": string,"id": string,"is_active": boolean,"name_ar": string,"name_en": string | null,"org_id": string,"parent_id": string | null,"sort_order": number,"sync_xid": unknown,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"is_active"?: boolean,"name_ar": string,"name_en"?: string | null,"org_id": string,"parent_id"?: string | null,"sort_order"?: number,"sync_xid"?: unknown,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"is_active"?: boolean,"name_ar"?: string,"name_en"?: string | null,"org_id"?: string,"parent_id"?: string | null,"sort_order"?: number,"sync_xid"?: unknown,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "categories_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "categories_parent_id_org_id_fkey"
      columns: ["parent_id","org_id"]
isOneToOne: false
      referencedRelation: "categories"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"customers": {
                  Row: {
                    "created_at": string,"email": string | null,"id": string,"is_active": boolean,"name": string,"notes": string | null,"org_id": string,"phone": string | null,"sync_xid": unknown,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"email"?: string | null,"id"?: string,"is_active"?: boolean,"name": string,"notes"?: string | null,"org_id": string,"phone"?: string | null,"sync_xid"?: unknown,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"email"?: string | null,"id"?: string,"is_active"?: boolean,"name"?: string,"notes"?: string | null,"org_id"?: string,"phone"?: string | null,"sync_xid"?: unknown,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "customers_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"discount_approvals": {
                  Row: {
                    "approved_amount": number,"approved_by": string,"binding": string | null,"created_at": string,"expires_at": string,"id": string,"kind": string,"order_client_uuid": string,"org_id": string,"requested_by": string,"store_id": string,"used_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "approved_amount": number,"approved_by": string,"binding"?: string | null,"created_at"?: string,"expires_at": string,"id"?: string,"kind"?: string,"order_client_uuid": string,"org_id": string,"requested_by": string,"store_id": string,"used_at"?: string | null
                  }
                  Update: {
                    "approved_amount"?: number,"approved_by"?: string,"binding"?: string | null,"created_at"?: string,"expires_at"?: string,"id"?: string,"kind"?: string,"order_client_uuid"?: string,"org_id"?: string,"requested_by"?: string,"store_id"?: string,"used_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "discount_approvals_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"held_orders": {
                  Row: {
                    "cart": NonNullable<Json>,"cart_uuid": string,"created_at": string,"org_id": string,"owner_member_id": string,"owner_user_id": string,"parked_at": string,"register_id": string,"status": string,"store_id": string,"sync_xid": unknown,"updated_at": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "cart": NonNullable<Json>,"cart_uuid": string,"created_at"?: string,"org_id": string,"owner_member_id": string,"owner_user_id": string,"parked_at"?: string,"register_id": string,"status"?: string,"store_id": string,"sync_xid"?: unknown,"updated_at"?: string,"version"?: number
                  }
                  Update: {
                    "cart"?: NonNullable<Json>,"cart_uuid"?: string,"created_at"?: string,"org_id"?: string,"owner_member_id"?: string,"owner_user_id"?: string,"parked_at"?: string,"register_id"?: string,"status"?: string,"store_id"?: string,"sync_xid"?: unknown,"updated_at"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "held_orders_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "held_orders_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"inventory_levels": {
                  Row: {
                    "on_hand": number,"org_id": string,"store_id": string,"sync_xid": unknown,"updated_at": string,"variant_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "on_hand"?: number,"org_id": string,"store_id": string,"sync_xid"?: unknown,"updated_at"?: string,"variant_id": string
                  }
                  Update: {
                    "on_hand"?: number,"org_id"?: string,"store_id"?: string,"sync_xid"?: unknown,"updated_at"?: string,"variant_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "inventory_levels_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "inventory_levels_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"inventory_movements": {
                  Row: {
                    "client_uuid": string | null,"created_at": string,"created_by": string | null,"id": string,"order_id": string | null,"org_id": string,"qty_delta": number,"reason": string | null,"reason_code": string | null,"return_id": string | null,"seq": number,"store_id": string,"type": Database["public"]['Enums']["movement_type"],"unit_cost": number | null,"variant_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "client_uuid"?: string | null,"created_at"?: string,"created_by"?: string | null,"id"?: string,"order_id"?: string | null,"org_id": string,"qty_delta": number,"reason"?: string | null,"reason_code"?: string | null,"return_id"?: string | null,"seq"?: never,"store_id": string,"type": Database["public"]['Enums']["movement_type"],"unit_cost"?: number | null,"variant_id": string
                  }
                  Update: {
                    "client_uuid"?: string | null,"created_at"?: string,"created_by"?: string | null,"id"?: string,"order_id"?: string | null,"org_id"?: string,"qty_delta"?: number,"reason"?: string | null,"reason_code"?: string | null,"return_id"?: string | null,"seq"?: never,"store_id"?: string,"type"?: Database["public"]['Enums']["movement_type"],"unit_cost"?: number | null,"variant_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "inventory_movements_order_id_org_id_fkey"
      columns: ["order_id","org_id"]
isOneToOne: false
      referencedRelation: "orders"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "inventory_movements_return_id_org_id_fkey"
      columns: ["return_id","org_id"]
isOneToOne: false
      referencedRelation: "returns"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "inventory_movements_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "inventory_movements_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"invitation_stores": {
                  Row: {
                    "invitation_id": string,"org_id": string,"store_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "invitation_id": string,"org_id": string,"store_id": string
                  }
                  Update: {
                    "invitation_id"?: string,"org_id"?: string,"store_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "invitation_stores_invitation_id_org_id_fkey"
      columns: ["invitation_id","org_id"]
isOneToOne: false
      referencedRelation: "invitations"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "invitation_stores_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"invitations": {
                  Row: {
                    "accepted_at": string | null,"accepted_by": string | null,"created_at": string,"email": string,"expires_at": string,"id": string,"invited_by": string,"last_sent_at": string,"org_id": string,"revoked_at": string | null,"revoked_by": string | null,"role": Database["public"]['Enums']["org_role"],"sent_count": number,"status": string,"token_hash": string,"updated_at": string,"verify_hash": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "accepted_at"?: string | null,"accepted_by"?: string | null,"created_at"?: string,"email": string,"expires_at": string,"id"?: string,"invited_by"?: string,"last_sent_at"?: string,"org_id": string,"revoked_at"?: string | null,"revoked_by"?: string | null,"role": Database["public"]['Enums']["org_role"],"sent_count"?: number,"status"?: string,"token_hash": string,"updated_at"?: string,"verify_hash"?: string | null
                  }
                  Update: {
                    "accepted_at"?: string | null,"accepted_by"?: string | null,"created_at"?: string,"email"?: string,"expires_at"?: string,"id"?: string,"invited_by"?: string,"last_sent_at"?: string,"org_id"?: string,"revoked_at"?: string | null,"revoked_by"?: string | null,"role"?: Database["public"]['Enums']["org_role"],"sent_count"?: number,"status"?: string,"token_hash"?: string,"updated_at"?: string,"verify_hash"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "invitations_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"member_pins": {
                  Row: {
                    "created_at": string,"failed_attempts": number,"locked_until": string | null,"member_id": string,"must_change": boolean,"org_id": string,"pin_hash": string,"pin_length": number | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"failed_attempts"?: number,"locked_until"?: string | null,"member_id": string,"must_change"?: boolean,"org_id": string,"pin_hash": string,"pin_length"?: number | null,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"failed_attempts"?: number,"locked_until"?: string | null,"member_id"?: string,"must_change"?: boolean,"org_id"?: string,"pin_hash"?: string,"pin_length"?: number | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "member_pins_member_id_org_id_fkey"
      columns: ["member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"member_stores": {
                  Row: {
                    "created_at": string,"member_id": string,"org_id": string,"store_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"member_id": string,"org_id": string,"store_id": string
                  }
                  Update: {
                    "created_at"?: string,"member_id"?: string,"org_id"?: string,"store_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "member_stores_member_id_org_id_fkey"
      columns: ["member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "member_stores_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"order_items": {
                  Row: {
                    "catalog_unit_price": number | null,"created_at": string,"discount_amount": number,"id": string,"line_total": number,"name_ar": string,"name_en": string | null,"order_discount_share": number,"order_id": string,"org_id": string,"price_source": string,"quantity": number,"scale_barcode": string | null,"sell_by": Database["public"]['Enums']["sell_by"],"sku": string | null,"sort_order": number,"store_id": string,"tax_amount": number,"tax_rate_bp": number,"unit_cost": number | null,"unit_price": number,"variant_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "catalog_unit_price"?: number | null,"created_at"?: string,"discount_amount"?: number,"id"?: string,"line_total": number,"name_ar": string,"name_en"?: string | null,"order_discount_share"?: number,"order_id": string,"org_id": string,"price_source"?: string,"quantity": number,"scale_barcode"?: string | null,"sell_by": Database["public"]['Enums']["sell_by"],"sku"?: string | null,"sort_order"?: number,"store_id": string,"tax_amount"?: number,"tax_rate_bp"?: number,"unit_cost"?: number | null,"unit_price": number,"variant_id": string
                  }
                  Update: {
                    "catalog_unit_price"?: number | null,"created_at"?: string,"discount_amount"?: number,"id"?: string,"line_total"?: number,"name_ar"?: string,"name_en"?: string | null,"order_discount_share"?: number,"order_id"?: string,"org_id"?: string,"price_source"?: string,"quantity"?: number,"scale_barcode"?: string | null,"sell_by"?: Database["public"]['Enums']["sell_by"],"sku"?: string | null,"sort_order"?: number,"store_id"?: string,"tax_amount"?: number,"tax_rate_bp"?: number,"unit_cost"?: number | null,"unit_price"?: number,"variant_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "order_items_order_id_store_id_fkey"
      columns: ["order_id","store_id"]
isOneToOne: false
      referencedRelation: "orders"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "order_items_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "order_items_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"orders": {
                  Row: {
                    "change_due": number,"client_created_at": string | null,"client_uuid": string,"completed_at": string | null,"created_at": string,"created_by": string,"customer_id": string | null,"discount_approved_by": string | null,"discount_total": number,"id": string,"note": string | null,"order_discount_amount": number,"org_id": string,"paid_total": number,"receipt_dup": number,"receipt_number": string,"receipt_seq": number | null,"register_id": string,"request_hash": string | null,"returned_total": number,"shift_id": string | null,"sold_offline": boolean,"status": Database["public"]['Enums']["order_status"],"store_id": string,"subtotal": number,"synced_by": string | null,"tax_total": number,"total": number,"updated_at": string,"void_reason": string | null,"voided_at": string | null,"voided_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "change_due"?: number,"client_created_at"?: string | null,"client_uuid": string,"completed_at"?: string | null,"created_at"?: string,"created_by"?: string,"customer_id"?: string | null,"discount_approved_by"?: string | null,"discount_total"?: number,"id"?: string,"note"?: string | null,"order_discount_amount"?: number,"org_id": string,"paid_total"?: number,"receipt_dup"?: number,"receipt_number": string,"receipt_seq"?: number | null,"register_id": string,"request_hash"?: string | null,"returned_total"?: number,"shift_id"?: string | null,"sold_offline"?: boolean,"status"?: Database["public"]['Enums']["order_status"],"store_id": string,"subtotal"?: number,"synced_by"?: string | null,"tax_total"?: number,"total"?: number,"updated_at"?: string,"void_reason"?: string | null,"voided_at"?: string | null,"voided_by"?: string | null
                  }
                  Update: {
                    "change_due"?: number,"client_created_at"?: string | null,"client_uuid"?: string,"completed_at"?: string | null,"created_at"?: string,"created_by"?: string,"customer_id"?: string | null,"discount_approved_by"?: string | null,"discount_total"?: number,"id"?: string,"note"?: string | null,"order_discount_amount"?: number,"org_id"?: string,"paid_total"?: number,"receipt_dup"?: number,"receipt_number"?: string,"receipt_seq"?: number | null,"register_id"?: string,"request_hash"?: string | null,"returned_total"?: number,"shift_id"?: string | null,"sold_offline"?: boolean,"status"?: Database["public"]['Enums']["order_status"],"store_id"?: string,"subtotal"?: number,"synced_by"?: string | null,"tax_total"?: number,"total"?: number,"updated_at"?: string,"void_reason"?: string | null,"voided_at"?: string | null,"voided_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "orders_customer_id_org_id_fkey"
      columns: ["customer_id","org_id"]
isOneToOne: false
      referencedRelation: "customers"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "orders_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "orders_shift_id_store_id_fkey"
      columns: ["shift_id","store_id"]
isOneToOne: false
      referencedRelation: "shifts"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "orders_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"org_barcode_counters": {
                  Row: {
                    "next_value": number,"org_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "next_value"?: number,"org_id": string,"updated_at"?: string
                  }
                  Update: {
                    "next_value"?: number,"org_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "org_barcode_counters_org_id_fkey"
      columns: ["org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"org_members": {
                  Row: {
                    "created_at": string,"deactivated_at": string | null,"deactivated_by": string | null,"id": string,"kind": string,"login": string,"org_id": string,"role": Database["public"]['Enums']["org_role"],"status": Database["public"]['Enums']["member_status"],"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"deactivated_at"?: string | null,"deactivated_by"?: string | null,"id"?: string,"kind"?: string,"login"?: string,"org_id": string,"role": Database["public"]['Enums']["org_role"],"status"?: Database["public"]['Enums']["member_status"],"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"deactivated_at"?: string | null,"deactivated_by"?: string | null,"id"?: string,"kind"?: string,"login"?: string,"org_id"?: string,"role"?: Database["public"]['Enums']["org_role"],"status"?: Database["public"]['Enums']["member_status"],"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "org_members_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"organizations": {
                  Row: {
                    "created_at": string,"created_by": string | null,"currency": string,"default_locale": string,"id": string,"max_offline_approval_amount": number,"max_offline_approval_bp": number,"name": string,"prices_include_tax": boolean,"primary_owner_member_id": string | null,"return_window_days": number,"settings": NonNullable<Json>,"shift_variance_threshold": number,"slug": string,"sync_alert_hours": number,"timezone": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"currency"?: string,"default_locale"?: string,"id"?: string,"max_offline_approval_amount"?: number,"max_offline_approval_bp"?: number,"name": string,"prices_include_tax"?: boolean,"primary_owner_member_id"?: string | null,"return_window_days"?: number,"settings"?: NonNullable<Json>,"shift_variance_threshold"?: number,"slug": string,"sync_alert_hours"?: number,"timezone"?: string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"currency"?: string,"default_locale"?: string,"id"?: string,"max_offline_approval_amount"?: number,"max_offline_approval_bp"?: number,"name"?: string,"prices_include_tax"?: boolean,"primary_owner_member_id"?: string | null,"return_window_days"?: number,"settings"?: NonNullable<Json>,"shift_variance_threshold"?: number,"slug"?: string,"sync_alert_hours"?: number,"timezone"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "organizations_primary_owner_fk"
      columns: ["primary_owner_member_id","id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"pairing_codes": {
                  Row: {
                    "code_hash": string,"created_at": string,"created_by": string,"expires_at": string,"id": string,"org_id": string,"register_code": string | null,"register_id": string | null,"register_name": string | null,"revoked_at": string | null,"revoked_by": string | null,"store_id": string,"used_at": string | null,"used_member_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "code_hash": string,"created_at"?: string,"created_by"?: string,"expires_at": string,"id"?: string,"org_id": string,"register_code"?: string | null,"register_id"?: string | null,"register_name"?: string | null,"revoked_at"?: string | null,"revoked_by"?: string | null,"store_id": string,"used_at"?: string | null,"used_member_id"?: string | null
                  }
                  Update: {
                    "code_hash"?: string,"created_at"?: string,"created_by"?: string,"expires_at"?: string,"id"?: string,"org_id"?: string,"register_code"?: string | null,"register_id"?: string | null,"register_name"?: string | null,"revoked_at"?: string | null,"revoked_by"?: string | null,"store_id"?: string,"used_at"?: string | null,"used_member_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "pairing_codes_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "pairing_codes_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "pairing_codes_used_member_id_org_id_fkey"
      columns: ["used_member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"payments": {
                  Row: {
                    "amount": number,"change_amount": number | null,"client_uuid": string | null,"created_at": string,"created_by": string,"id": string,"kind": Database["public"]['Enums']["payment_kind"],"method": Database["public"]['Enums']["payment_method"],"order_id": string | null,"org_id": string,"reference": string | null,"return_id": string | null,"shift_id": string | null,"status": Database["public"]['Enums']["payment_status"],"store_id": string,"tendered_amount": number | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount": number,"change_amount"?: number | null,"client_uuid"?: string | null,"created_at"?: string,"created_by"?: string,"id"?: string,"kind"?: Database["public"]['Enums']["payment_kind"],"method": Database["public"]['Enums']["payment_method"],"order_id"?: string | null,"org_id": string,"reference"?: string | null,"return_id"?: string | null,"shift_id"?: string | null,"status"?: Database["public"]['Enums']["payment_status"],"store_id": string,"tendered_amount"?: number | null,"updated_at"?: string
                  }
                  Update: {
                    "amount"?: number,"change_amount"?: number | null,"client_uuid"?: string | null,"created_at"?: string,"created_by"?: string,"id"?: string,"kind"?: Database["public"]['Enums']["payment_kind"],"method"?: Database["public"]['Enums']["payment_method"],"order_id"?: string | null,"org_id"?: string,"reference"?: string | null,"return_id"?: string | null,"shift_id"?: string | null,"status"?: Database["public"]['Enums']["payment_status"],"store_id"?: string,"tendered_amount"?: number | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "payments_order_id_store_id_fkey"
      columns: ["order_id","store_id"]
isOneToOne: false
      referencedRelation: "orders"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "payments_return_id_store_id_fkey"
      columns: ["return_id","store_id"]
isOneToOne: false
      referencedRelation: "returns"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "payments_shift_id_store_id_fkey"
      columns: ["shift_id","store_id"]
isOneToOne: false
      referencedRelation: "shifts"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "payments_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"plans": {
                  Row: {
                    "code": string,"created_at": string,"features": NonNullable<Json>,"id": string,"is_active": boolean,"is_default": boolean,"limits": NonNullable<Json>,"name_ar": string,"name_en": string,"price_monthly": number,"price_yearly": number,"sort_order": number,"trial_days": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "code": string,"created_at"?: string,"features"?: NonNullable<Json>,"id"?: string,"is_active"?: boolean,"is_default"?: boolean,"limits"?: NonNullable<Json>,"name_ar": string,"name_en": string,"price_monthly": number,"price_yearly"?: number,"sort_order"?: number,"trial_days"?: number,"updated_at"?: string
                  }
                  Update: {
                    "code"?: string,"created_at"?: string,"features"?: NonNullable<Json>,"id"?: string,"is_active"?: boolean,"is_default"?: boolean,"limits"?: NonNullable<Json>,"name_ar"?: string,"name_en"?: string,"price_monthly"?: number,"price_yearly"?: number,"sort_order"?: number,"trial_days"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"platform_admins": {
                  Row: {
                    "created_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"platform_settings": {
                  Row: {
                    "cancel_after_days": number,"grace_days": number,"id": boolean,"payment_instructions": NonNullable<Json>,"providers": (string)[],"seller": NonNullable<Json>,"updated_at": string,"updated_by": string | null,"vat_rate_bp": number
                  }
                  ComputedFields: never
                  Insert: {
                    "cancel_after_days"?: number,"grace_days"?: number,"id"?: boolean,"payment_instructions"?: NonNullable<Json>,"providers"?: (string)[],"seller"?: NonNullable<Json>,"updated_at"?: string,"updated_by"?: string | null,"vat_rate_bp"?: number
                  }
                  Update: {
                    "cancel_after_days"?: number,"grace_days"?: number,"id"?: boolean,"payment_instructions"?: NonNullable<Json>,"providers"?: (string)[],"seller"?: NonNullable<Json>,"updated_at"?: string,"updated_by"?: string | null,"vat_rate_bp"?: number
                  }
                  Relationships: [
                    
                  ]
                },"pos_events": {
                  Row: {
                    "amount": number,"approved_by": string | null,"client_at": string | null,"client_uuid": string,"created_at": string,"detail": NonNullable<Json>,"id": string,"kind": string,"member_id": string,"order_client_uuid": string | null,"org_id": string,"quantity": number | null,"register_id": string,"shift_id": string | null,"store_id": string,"synced_by": string | null,"user_id": string,"variant_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "amount"?: number,"approved_by"?: string | null,"client_at"?: string | null,"client_uuid": string,"created_at"?: string,"detail"?: NonNullable<Json>,"id"?: string,"kind": string,"member_id": string,"order_client_uuid"?: string | null,"org_id": string,"quantity"?: number | null,"register_id": string,"shift_id"?: string | null,"store_id": string,"synced_by"?: string | null,"user_id": string,"variant_id"?: string | null
                  }
                  Update: {
                    "amount"?: number,"approved_by"?: string | null,"client_at"?: string | null,"client_uuid"?: string,"created_at"?: string,"detail"?: NonNullable<Json>,"id"?: string,"kind"?: string,"member_id"?: string,"order_client_uuid"?: string | null,"org_id"?: string,"quantity"?: number | null,"register_id"?: string,"shift_id"?: string | null,"store_id"?: string,"synced_by"?: string | null,"user_id"?: string,"variant_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "pos_events_member_id_org_id_fkey"
      columns: ["member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "pos_events_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "pos_events_shift_id_store_id_fkey"
      columns: ["shift_id","store_id"]
isOneToOne: false
      referencedRelation: "shifts"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "pos_events_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "pos_events_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"product_variants": {
                  Row: {
                    "barcode": string | null,"cost": number | null,"created_at": string,"id": string,"is_active": boolean,"low_stock_threshold": number | null,"name_ar": string | null,"name_en": string | null,"org_id": string,"price": number | null,"price_per_kg": number | null,"product_id": string,"scale_plu": string | null,"sell_by": Database["public"]['Enums']["sell_by"],"sku": string | null,"sort_order": number,"sync_xid": unknown,"track_inventory": boolean,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "barcode"?: string | null,"cost"?: number | null,"created_at"?: string,"id"?: string,"is_active"?: boolean,"low_stock_threshold"?: number | null,"name_ar"?: string | null,"name_en"?: string | null,"org_id": string,"price"?: number | null,"price_per_kg"?: number | null,"product_id": string,"scale_plu"?: string | null,"sell_by"?: Database["public"]['Enums']["sell_by"],"sku"?: string | null,"sort_order"?: number,"sync_xid"?: unknown,"track_inventory"?: boolean,"updated_at"?: string
                  }
                  Update: {
                    "barcode"?: string | null,"cost"?: number | null,"created_at"?: string,"id"?: string,"is_active"?: boolean,"low_stock_threshold"?: number | null,"name_ar"?: string | null,"name_en"?: string | null,"org_id"?: string,"price"?: number | null,"price_per_kg"?: number | null,"product_id"?: string,"scale_plu"?: string | null,"sell_by"?: Database["public"]['Enums']["sell_by"],"sku"?: string | null,"sort_order"?: number,"sync_xid"?: unknown,"track_inventory"?: boolean,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "product_variants_product_id_org_id_fkey"
      columns: ["product_id","org_id"]
isOneToOne: false
      referencedRelation: "products"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"products": {
                  Row: {
                    "category_id": string | null,"created_at": string,"description": string | null,"id": string,"image_path": string | null,"is_active": boolean,"name_ar": string,"name_en": string | null,"org_id": string,"search_text": string,"sync_xid": unknown,"tax_rate_bp": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "category_id"?: string | null,"created_at"?: string,"description"?: string | null,"id"?: string,"image_path"?: string | null,"is_active"?: boolean,"name_ar": string,"name_en"?: string | null,"org_id": string,"search_text"?: string,"sync_xid"?: unknown,"tax_rate_bp"?: number,"updated_at"?: string
                  }
                  Update: {
                    "category_id"?: string | null,"created_at"?: string,"description"?: string | null,"id"?: string,"image_path"?: string | null,"is_active"?: boolean,"name_ar"?: string,"name_en"?: string | null,"org_id"?: string,"search_text"?: string,"sync_xid"?: unknown,"tax_rate_bp"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "products_category_id_org_id_fkey"
      columns: ["category_id","org_id"]
isOneToOne: false
      referencedRelation: "categories"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "products_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"profiles": {
                  Row: {
                    "created_at": string,"full_name": string | null,"id": string,"phone": string | null,"preferred_locale": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"full_name"?: string | null,"id": string,"phone"?: string | null,"preferred_locale"?: string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"full_name"?: string | null,"id"?: string,"phone"?: string | null,"preferred_locale"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"register_counters": {
                  Row: {
                    "last_return_seq": number,"last_seq": number,"last_z_seq": number,"org_id": string,"register_id": string,"store_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "last_return_seq"?: number,"last_seq"?: number,"last_z_seq"?: number,"org_id": string,"register_id": string,"store_id": string,"updated_at"?: string
                  }
                  Update: {
                    "last_return_seq"?: number,"last_seq"?: number,"last_z_seq"?: number,"org_id"?: string,"register_id"?: string,"store_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "register_counters_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "register_counters_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"register_devices": {
                  Row: {
                    "app_version": string | null,"claimed_at": string,"claimed_by": string,"device_id": string,"failed_count": number,"last_seen_at": string,"oldest_pending_at": string | null,"org_id": string,"pending_count": number,"register_id": string,"released_at": string | null,"store_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "app_version"?: string | null,"claimed_at"?: string,"claimed_by": string,"device_id": string,"failed_count"?: number,"last_seen_at"?: string,"oldest_pending_at"?: string | null,"org_id": string,"pending_count"?: number,"register_id": string,"released_at"?: string | null,"store_id": string
                  }
                  Update: {
                    "app_version"?: string | null,"claimed_at"?: string,"claimed_by"?: string,"device_id"?: string,"failed_count"?: number,"last_seen_at"?: string,"oldest_pending_at"?: string | null,"org_id"?: string,"pending_count"?: number,"register_id"?: string,"released_at"?: string | null,"store_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "register_devices_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "register_devices_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"registers": {
                  Row: {
                    "code": string,"created_at": string,"device_id": string | null,"id": string,"is_active": boolean,"last_seen_at": string | null,"name": string,"org_id": string,"paired_member_id": string | null,"print_settings": NonNullable<Json>,"store_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "code": string,"created_at"?: string,"device_id"?: string | null,"id"?: string,"is_active"?: boolean,"last_seen_at"?: string | null,"name": string,"org_id": string,"paired_member_id"?: string | null,"print_settings"?: NonNullable<Json>,"store_id": string,"updated_at"?: string
                  }
                  Update: {
                    "code"?: string,"created_at"?: string,"device_id"?: string | null,"id"?: string,"is_active"?: boolean,"last_seen_at"?: string | null,"name"?: string,"org_id"?: string,"paired_member_id"?: string | null,"print_settings"?: NonNullable<Json>,"store_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "registers_paired_member_id_org_id_fkey"
      columns: ["paired_member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "registers_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"return_items": {
                  Row: {
                    "amount": number,"created_at": string,"disposition": string,"id": string,"order_item_id": string | null,"org_id": string,"quantity": number,"return_id": string,"sell_by": Database["public"]['Enums']["sell_by"] | null,"store_id": string,"sync_xid": unknown,"tax_amount": number,"unit_cost": number | null,"unit_price": number | null,"variant_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount": number,"created_at"?: string,"disposition"?: string,"id"?: string,"order_item_id"?: string | null,"org_id": string,"quantity": number,"return_id": string,"sell_by"?: Database["public"]['Enums']["sell_by"] | null,"store_id": string,"sync_xid"?: unknown,"tax_amount"?: number,"unit_cost"?: number | null,"unit_price"?: number | null,"variant_id": string
                  }
                  Update: {
                    "amount"?: number,"created_at"?: string,"disposition"?: string,"id"?: string,"order_item_id"?: string | null,"org_id"?: string,"quantity"?: number,"return_id"?: string,"sell_by"?: Database["public"]['Enums']["sell_by"] | null,"store_id"?: string,"sync_xid"?: unknown,"tax_amount"?: number,"unit_cost"?: number | null,"unit_price"?: number | null,"variant_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "return_items_order_item_id_org_id_fkey"
      columns: ["order_item_id","org_id"]
isOneToOne: false
      referencedRelation: "order_items"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "return_items_return_id_store_id_fkey"
      columns: ["return_id","store_id"]
isOneToOne: false
      referencedRelation: "returns"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "return_items_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "return_items_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"returns": {
                  Row: {
                    "approved_by": string | null,"client_created_at": string | null,"client_uuid": string,"created_at": string,"created_by": string,"exchange_order_id": string | null,"id": string,"kind": string,"late": boolean,"member_id": string | null,"no_receipt": boolean,"order_client_uuid": string | null,"order_id": string | null,"org_id": string,"reason": string | null,"receipt_dup": number,"receipt_number": string | null,"receipt_seq": number | null,"refund_mode": string,"register_id": string | null,"request_hash": string | null,"shift_id": string | null,"sold_offline": boolean,"status": Database["public"]['Enums']["return_status"],"store_id": string,"subtotal": number,"synced_by": string | null,"tax_total": number,"total": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "approved_by"?: string | null,"client_created_at"?: string | null,"client_uuid": string,"created_at"?: string,"created_by"?: string,"exchange_order_id"?: string | null,"id"?: string,"kind"?: string,"late"?: boolean,"member_id"?: string | null,"no_receipt"?: boolean,"order_client_uuid"?: string | null,"order_id"?: string | null,"org_id": string,"reason"?: string | null,"receipt_dup"?: number,"receipt_number"?: string | null,"receipt_seq"?: number | null,"refund_mode"?: string,"register_id"?: string | null,"request_hash"?: string | null,"shift_id"?: string | null,"sold_offline"?: boolean,"status"?: Database["public"]['Enums']["return_status"],"store_id": string,"subtotal"?: number,"synced_by"?: string | null,"tax_total"?: number,"total"?: number,"updated_at"?: string
                  }
                  Update: {
                    "approved_by"?: string | null,"client_created_at"?: string | null,"client_uuid"?: string,"created_at"?: string,"created_by"?: string,"exchange_order_id"?: string | null,"id"?: string,"kind"?: string,"late"?: boolean,"member_id"?: string | null,"no_receipt"?: boolean,"order_client_uuid"?: string | null,"order_id"?: string | null,"org_id"?: string,"reason"?: string | null,"receipt_dup"?: number,"receipt_number"?: string | null,"receipt_seq"?: number | null,"refund_mode"?: string,"register_id"?: string | null,"request_hash"?: string | null,"shift_id"?: string | null,"sold_offline"?: boolean,"status"?: Database["public"]['Enums']["return_status"],"store_id"?: string,"subtotal"?: number,"synced_by"?: string | null,"tax_total"?: number,"total"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "returns_exchange_order_id_org_id_fkey"
      columns: ["exchange_order_id","org_id"]
isOneToOne: false
      referencedRelation: "orders"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "returns_member_id_org_id_fkey"
      columns: ["member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "returns_order_id_org_id_fkey"
      columns: ["order_id","org_id"]
isOneToOne: false
      referencedRelation: "orders"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "returns_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "returns_shift_id_store_id_fkey"
      columns: ["shift_id","store_id"]
isOneToOne: false
      referencedRelation: "shifts"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "returns_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"role_permissions": {
                  Row: {
                    "cash_movement": Database["public"]['Enums']["permission_level"],"cash_movement_limit": number | null,"created_at": string,"id": string,"max_discount_bp": number,"no_sale": Database["public"]['Enums']["permission_level"],"org_id": string,"price_override": Database["public"]['Enums']["permission_level"],"refund": Database["public"]['Enums']["permission_level"],"refund_limit": number | null,"reprint": Database["public"]['Enums']["permission_level"],"return_no_receipt": Database["public"]['Enums']["permission_level"],"role": Database["public"]['Enums']["org_role"],"updated_at": string,"updated_by": string | null,"view_shift_totals": Database["public"]['Enums']["permission_level"],"void_cart": Database["public"]['Enums']["permission_level"],"void_line": Database["public"]['Enums']["permission_level"]
                  }
                  ComputedFields: never
                  Insert: {
                    "cash_movement"?: Database["public"]['Enums']["permission_level"],"cash_movement_limit"?: number | null,"created_at"?: string,"id"?: string,"max_discount_bp"?: number,"no_sale"?: Database["public"]['Enums']["permission_level"],"org_id": string,"price_override"?: Database["public"]['Enums']["permission_level"],"refund"?: Database["public"]['Enums']["permission_level"],"refund_limit"?: number | null,"reprint"?: Database["public"]['Enums']["permission_level"],"return_no_receipt"?: Database["public"]['Enums']["permission_level"],"role": Database["public"]['Enums']["org_role"],"updated_at"?: string,"updated_by"?: string | null,"view_shift_totals"?: Database["public"]['Enums']["permission_level"],"void_cart"?: Database["public"]['Enums']["permission_level"],"void_line"?: Database["public"]['Enums']["permission_level"]
                  }
                  Update: {
                    "cash_movement"?: Database["public"]['Enums']["permission_level"],"cash_movement_limit"?: number | null,"created_at"?: string,"id"?: string,"max_discount_bp"?: number,"no_sale"?: Database["public"]['Enums']["permission_level"],"org_id"?: string,"price_override"?: Database["public"]['Enums']["permission_level"],"refund"?: Database["public"]['Enums']["permission_level"],"refund_limit"?: number | null,"reprint"?: Database["public"]['Enums']["permission_level"],"return_no_receipt"?: Database["public"]['Enums']["permission_level"],"role"?: Database["public"]['Enums']["org_role"],"updated_at"?: string,"updated_by"?: string | null,"view_shift_totals"?: Database["public"]['Enums']["permission_level"],"void_cart"?: Database["public"]['Enums']["permission_level"],"void_line"?: Database["public"]['Enums']["permission_level"]
                  }
                  Relationships: [
                    {
      foreignKeyName: "role_permissions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"shifts": {
                  Row: {
                    "cash_difference": number | null,"cashier_member_id": string | null,"client_uuid": string | null,"close_client_uuid": string | null,"close_summary": Json | null,"closed_at": string | null,"closed_by": string | null,"closed_offline": boolean,"counted_breakdown": Json | null,"counted_cash": number | null,"created_at": string,"expected_cash": number | null,"id": string,"notes": string | null,"opened_at": string,"opened_by": string,"opening_cash": number,"org_id": string,"register_id": string,"status": Database["public"]['Enums']["shift_status"],"store_id": string,"terminal_totals": Json | null,"updated_at": string,"variance_approved_at": string | null,"variance_approved_by": string | null,"variance_status": string | null,"z_number": string | null,"z_seq": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cash_difference"?: never,"cashier_member_id"?: string | null,"client_uuid"?: string | null,"close_client_uuid"?: string | null,"close_summary"?: Json | null,"closed_at"?: string | null,"closed_by"?: string | null,"closed_offline"?: boolean,"counted_breakdown"?: Json | null,"counted_cash"?: number | null,"created_at"?: string,"expected_cash"?: number | null,"id"?: string,"notes"?: string | null,"opened_at"?: string,"opened_by"?: string,"opening_cash"?: number,"org_id": string,"register_id": string,"status"?: Database["public"]['Enums']["shift_status"],"store_id": string,"terminal_totals"?: Json | null,"updated_at"?: string,"variance_approved_at"?: string | null,"variance_approved_by"?: string | null,"variance_status"?: string | null,"z_number"?: string | null,"z_seq"?: number | null
                  }
                  Update: {
                    "cash_difference"?: never,"cashier_member_id"?: string | null,"client_uuid"?: string | null,"close_client_uuid"?: string | null,"close_summary"?: Json | null,"closed_at"?: string | null,"closed_by"?: string | null,"closed_offline"?: boolean,"counted_breakdown"?: Json | null,"counted_cash"?: number | null,"created_at"?: string,"expected_cash"?: number | null,"id"?: string,"notes"?: string | null,"opened_at"?: string,"opened_by"?: string,"opening_cash"?: number,"org_id"?: string,"register_id"?: string,"status"?: Database["public"]['Enums']["shift_status"],"store_id"?: string,"terminal_totals"?: Json | null,"updated_at"?: string,"variance_approved_at"?: string | null,"variance_approved_by"?: string | null,"variance_status"?: string | null,"z_number"?: string | null,"z_seq"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "shifts_cashier_member_id_org_id_fkey"
      columns: ["cashier_member_id","org_id"]
isOneToOne: false
      referencedRelation: "org_members"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "shifts_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "shifts_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"stores": {
                  Row: {
                    "address": string | null,"code": string,"created_at": string,"day_cutoff_hour": number,"id": string,"is_active": boolean,"name": string,"org_id": string,"phone": string | null,"receipt_footer": string | null,"receipt_header": string | null,"scale_barcode": NonNullable<Json>,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "address"?: string | null,"code": string,"created_at"?: string,"day_cutoff_hour"?: number,"id"?: string,"is_active"?: boolean,"name": string,"org_id": string,"phone"?: string | null,"receipt_footer"?: string | null,"receipt_header"?: string | null,"scale_barcode"?: NonNullable<Json>,"updated_at"?: string
                  }
                  Update: {
                    "address"?: string | null,"code"?: string,"created_at"?: string,"day_cutoff_hour"?: number,"id"?: string,"is_active"?: boolean,"name"?: string,"org_id"?: string,"phone"?: string | null,"receipt_footer"?: string | null,"receipt_header"?: string | null,"scale_barcode"?: NonNullable<Json>,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "stores_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"subscriptions": {
                  Row: {
                    "admin_restricted_at": string | null,"admin_restricted_reason": string | null,"billing_interval": Database["public"]['Enums']["billing_interval"],"cancel_at": string | null,"canceled_at": string | null,"comp_note": string | null,"comp_until": string | null,"created_at": string,"current_period_end": string | null,"current_period_start": string | null,"discount_bp": number,"discount_until": string | null,"id": string,"org_id": string,"pending_interval": Database["public"]['Enums']["billing_interval"] | null,"pending_plan_id": string | null,"plan_id": string,"provider": string | null,"provider_customer_ref": string | null,"provider_subscription_ref": string | null,"status": Database["public"]['Enums']["subscription_status"],"trial_ends_at": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "admin_restricted_at"?: string | null,"admin_restricted_reason"?: string | null,"billing_interval"?: Database["public"]['Enums']["billing_interval"],"cancel_at"?: string | null,"canceled_at"?: string | null,"comp_note"?: string | null,"comp_until"?: string | null,"created_at"?: string,"current_period_end"?: string | null,"current_period_start"?: string | null,"discount_bp"?: number,"discount_until"?: string | null,"id"?: string,"org_id": string,"pending_interval"?: Database["public"]['Enums']["billing_interval"] | null,"pending_plan_id"?: string | null,"plan_id": string,"provider"?: string | null,"provider_customer_ref"?: string | null,"provider_subscription_ref"?: string | null,"status": Database["public"]['Enums']["subscription_status"],"trial_ends_at"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "admin_restricted_at"?: string | null,"admin_restricted_reason"?: string | null,"billing_interval"?: Database["public"]['Enums']["billing_interval"],"cancel_at"?: string | null,"canceled_at"?: string | null,"comp_note"?: string | null,"comp_until"?: string | null,"created_at"?: string,"current_period_end"?: string | null,"current_period_start"?: string | null,"discount_bp"?: number,"discount_until"?: string | null,"id"?: string,"org_id"?: string,"pending_interval"?: Database["public"]['Enums']["billing_interval"] | null,"pending_plan_id"?: string | null,"plan_id"?: string,"provider"?: string | null,"provider_customer_ref"?: string | null,"provider_subscription_ref"?: string | null,"status"?: Database["public"]['Enums']["subscription_status"],"trial_ends_at"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "subscriptions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: true
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "subscriptions_pending_plan_id_fkey"
      columns: ["pending_plan_id"]
isOneToOne: false
      referencedRelation: "plans"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "subscriptions_plan_id_fkey"
      columns: ["plan_id"]
isOneToOne: false
      referencedRelation: "plans"
      referencedColumns: ["id"]
    }
                  ]
                },"sync_failures": {
                  Row: {
                    "attempts": number,"client_uuid": string,"detail": string | null,"first_at": string,"hint": string | null,"kind": string,"last_at": string,"org_id": string,"payload": NonNullable<Json>,"register_id": string,"reported_by": string,"resolution": string | null,"resolution_note": string | null,"resolved_at": string | null,"resolved_by": string | null,"store_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempts"?: number,"client_uuid": string,"detail"?: string | null,"first_at"?: string,"hint"?: string | null,"kind"?: string,"last_at"?: string,"org_id": string,"payload": NonNullable<Json>,"register_id": string,"reported_by": string,"resolution"?: string | null,"resolution_note"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null,"store_id": string
                  }
                  Update: {
                    "attempts"?: number,"client_uuid"?: string,"detail"?: string | null,"first_at"?: string,"hint"?: string | null,"kind"?: string,"last_at"?: string,"org_id"?: string,"payload"?: NonNullable<Json>,"register_id"?: string,"reported_by"?: string,"resolution"?: string | null,"resolution_note"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null,"store_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "sync_failures_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "sync_failures_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"sync_flags": {
                  Row: {
                    "created_at": string,"detail": NonNullable<Json>,"id": string,"kind": string,"order_id": string | null,"org_id": string,"register_id": string | null,"resolution_note": string | null,"resolved_at": string | null,"resolved_by": string | null,"store_id": string,"variant_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"detail"?: NonNullable<Json>,"id"?: string,"kind": string,"order_id"?: string | null,"org_id": string,"register_id"?: string | null,"resolution_note"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null,"store_id": string,"variant_id"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"detail"?: NonNullable<Json>,"id"?: string,"kind"?: string,"order_id"?: string | null,"org_id"?: string,"register_id"?: string | null,"resolution_note"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null,"store_id"?: string,"variant_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "sync_flags_order_id_store_id_fkey"
      columns: ["order_id","store_id"]
isOneToOne: false
      referencedRelation: "orders"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "sync_flags_register_id_store_id_fkey"
      columns: ["register_id","store_id"]
isOneToOne: false
      referencedRelation: "registers"
      referencedColumns: ["id","store_id"]
    },{
      foreignKeyName: "sync_flags_store_id_org_id_fkey"
      columns: ["store_id","org_id"]
isOneToOne: false
      referencedRelation: "stores"
      referencedColumns: ["id","org_id"]
    },{
      foreignKeyName: "sync_flags_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                },"variant_price_history": {
                  Row: {
                    "id": number,"org_id": string,"price": number | null,"price_per_kg": number | null,"tax_rate_bp": number,"valid_from": string,"valid_to": string | null,"variant_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "id"?: never,"org_id": string,"price"?: number | null,"price_per_kg"?: number | null,"tax_rate_bp": number,"valid_from"?: string,"valid_to"?: string | null,"variant_id": string
                  }
                  Update: {
                    "id"?: never,"org_id"?: string,"price"?: number | null,"price_per_kg"?: number | null,"tax_rate_bp"?: number,"valid_from"?: string,"valid_to"?: string | null,"variant_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "variant_price_history_variant_id_org_id_fkey"
      columns: ["variant_id","org_id"]
isOneToOne: false
      referencedRelation: "product_variants"
      referencedColumns: ["id","org_id"]
    }
                  ]
                }
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "accept_invitation":
{ Args: { "p_token": string }; Returns: Json
                           },
"accept_invitation_new_account":
{ Args: { "p_token": string,"p_user_id": string,"p_verify": string }; Returns: Json
                           },
"add_staff":
{ Args: { "p_name": string,"p_org_id": string,"p_phone": string,"p_pin": string,"p_role": Database["public"]['Enums']["org_role"],"p_secret": string,"p_store_ids": (string)[],"p_user_id": string,"p_wrapped": Json }; Returns: string
                           },
"adjust_stock":
{ Args: { "p_client_uuid"?: string,"p_note"?: string,"p_quantity": number,"p_reason": string,"p_store_id": string,"p_unit_cost"?: number,"p_variant_id": string }; Returns: {
              "movement_id": string,"on_hand": number,"qty_delta": number
            }[]
                           },
"admin_approve_payment":
{ Args: { "p_payment_id": string }; Returns: Json
                           },
"admin_extend_trial":
{ Args: { "p_days": number,"p_org_id": string }; Returns: undefined
                           },
"admin_failed_emails":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"admin_org_detail":
{ Args: { "p_org_id": string }; Returns: Json
                           },
"admin_orgs":
{ Args: { "p_page"?: number,"p_search"?: string,"p_status"?: string }; Returns: Json
                           },
"admin_overview":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"admin_payments":
{ Args: { "p_page"?: number,"p_status"?: string }; Returns: Json
                           },
"admin_refund_payment":
{ Args: { "p_amount": number,"p_note": string,"p_payment_id": string }; Returns: undefined
                           },
"admin_reject_payment":
{ Args: { "p_payment_id": string,"p_reason": string }; Returns: undefined
                           },
"admin_restore":
{ Args: { "p_org_id": string }; Returns: undefined
                           },
"admin_restrict":
{ Args: { "p_org_id": string,"p_reason": string }; Returns: undefined
                           },
"admin_retry_email":
{ Args: { "p_id": string }; Returns: undefined
                           },
"admin_save_plan":
{ Args: { "p_plan": Json }; Returns: string
                           },
"admin_save_platform_settings":
{ Args: { "p_settings": Json }; Returns: undefined
                           },
"admin_set_comp":
{ Args: { "p_note": string,"p_org_id": string,"p_until": string }; Returns: undefined
                           },
"admin_set_discount":
{ Args: { "p_bp": number,"p_org_id": string,"p_until": string }; Returns: undefined
                           },
"approve_held_order":
{ Args: { "p_approver_member_id": string,"p_cart_uuid": string,"p_owner_user_id": string,"p_pin": string,"p_store_id": string }; Returns: Json
                           },
"approve_shift_variance":
{ Args: { "p_approver_member_id": string,"p_pin": string,"p_shift_id": string }; Returns: Json
                           },
"attach_cash_movement_photo":
{ Args: { "p_id": string,"p_path": string }; Returns: undefined
                           },
"billing_overview":
{ Args: { "p_org_id": string }; Returns: Json
                           },
"billing_provider_event":
{ Args: { "p_amount": number,"p_event_id": string,"p_payment_id": string,"p_provider": string,"p_provider_ref"?: string,"p_type": string }; Returns: Json
                           },
"billing_set_provider_ref":
{ Args: { "p_payment_id": string,"p_provider_ref": string }; Returns: undefined
                           },
"billing_status":
{ Args: { "p_org_id": string }; Returns: Json
                           },
"billing_tick":
{ Args: { "p_now"?: string }; Returns: Json
                           },
"cancel_payment":
{ Args: { "p_payment_id": string }; Returns: undefined
                           },
"cancel_scheduled_change":
{ Args: { "p_org_id": string }; Returns: undefined
                           },
"catalog_conflicts":
{ Args: { "p_barcodes": (string)[],"p_org_id": string,"p_skus": (string)[] }; Returns: {
              "has_movements": boolean,"kind": string,"product_name_ar": string,"sell_by": Database["public"]['Enums']["sell_by"],"value": string,"variant_id": string
            }[]
                           },
"change_pin_on_till":
{ Args: { "p_device_id": string,"p_member_id": string,"p_new_pin": string,"p_old_pin": string,"p_register_id": string,"p_secret": string,"p_wrapped": Json }; Returns: Json
                           },
"claim_pending_emails":
{ Args: { "p_limit"?: number }; Returns: {
              "data": Json,"id": string,"kind": string,"org_name": string,"to_email": string
            }[]
                           },
"claim_register":
{ Args: { "p_device_id": string,"p_force"?: boolean,"p_register_id": string }; Returns: Json
                           },
"close_shift":
{ Args: { "p": Json }; Returns: Json
                           },
"complete_exchange":
{ Args: { "p": Json }; Returns: Json
                           },
"complete_order":
{ Args: { "p_order": Json }; Returns: Json
                           },
"complete_return":
{ Args: { "p": Json }; Returns: Json
                           },
"create_invitation":
{ Args: { "p_email": string,"p_org_id": string,"p_pin"?: string,"p_role": Database["public"]['Enums']["org_role"],"p_store_ids": (string)[] }; Returns: Json
                           },
"create_organization":
{ Args: { "p_locale"?: string,"p_org_name": string,"p_store_address"?: string,"p_store_name": string,"p_store_phone"?: string }; Returns: string
                           },
"create_pairing_code":
{ Args: { "p_code": string,"p_name": string,"p_register_id": string,"p_store_id": string }; Returns: Json
                           },
"enroll_till_key":
{ Args: { "p_device_id": string,"p_member_id": string,"p_pin": string,"p_register_id": string,"p_secret": string,"p_wrapped": Json }; Returns: Json
                           },
"find_order_for_return":
{ Args: { "p_receipt_number": string,"p_store_id": string }; Returns: Json
                           },
"forgot_pin_precheck":
{ Args: { "p_email": string,"p_member_id": string,"p_org_id": string }; Returns: Json
                           },
"get_invitation":
{ Args: { "p_token": string }; Returns: Json
                           },
"import_products":
{ Args: { "p_rows": Json,"p_store_id": string }; Returns: Json
                           },
"invitation_lookup":
{ Args: { "p_token": string,"p_verify": string }; Returns: Json
                           },
"is_platform_admin":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"loss_prevention_events":
{ Args: { "p_from": string,"p_kind"?: string,"p_member_id"?: string,"p_org_id": string,"p_page"?: number,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"loss_prevention_summary":
{ Args: { "p_from": string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"mark_email_sent":
{ Args: { "p_error"?: string,"p_id": string }; Returns: undefined
                           },
"my_access_removed":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"my_offline_key_status":
{ Args: { "p_org_id": string }; Returns: Json
                           },
"new_invitation_verification":
{ Args: { "p_token": string }; Returns: Json
                           },
"open_shift":
{ Args: { "p_actor"?: Json,"p_client_uuid"?: string,"p_opening_cash": number,"p_register_id": string,"p_shift_id"?: string }; Returns: string
                           },
"pairing_precheck":
{ Args: { "p_client_key": string,"p_code": string }; Returns: Json
                           },
"pos_approvers":
{ Args: { "p_store_id": string }; Returns: {
              "full_name": string,"member_id": string,"role": Database["public"]['Enums']["org_role"]
            }[]
                           },
"pos_find_code":
{ Args: { "p_code": string,"p_store_id": string }; Returns: {
              "barcode": string,"category_id": string,"image_path": string,"low_stock_threshold": number,"name_ar": string,"name_en": string,"on_hand": number,"price": number,"price_per_kg": number,"product_id": string,"scale_grams": number,"scale_price": number,"sell_by": Database["public"]['Enums']["sell_by"],"sku": string,"tax_rate_bp": number,"track_inventory": boolean,"variant_id": string,"variant_name_ar": string,"variant_name_en": string
            }[]
                           },
"pos_sync_pull":
{ Args: { "p_after": Json,"p_limit"?: number,"p_register_id": string,"p_since": string,"p_upper": string }; Returns: Json
                           },
"pos_variants":
{ Args: { "p_category_id"?: string,"p_limit"?: number,"p_offset"?: number,"p_query"?: string,"p_store_id": string }; Returns: {
              "barcode": string,"category_id": string,"image_path": string,"low_stock_threshold": number,"name_ar": string,"name_en": string,"on_hand": number,"price": number,"price_per_kg": number,"product_id": string,"sell_by": Database["public"]['Enums']["sell_by"],"sku": string,"tax_rate_bp": number,"total_count": number,"track_inventory": boolean,"variant_id": string,"variant_name_ar": string,"variant_name_en": string
            }[]
                           },
"quote_plan_change":
{ Args: { "p_interval": Database["public"]['Enums']["billing_interval"],"p_org_id": string,"p_plan_code": string }; Returns: Json
                           },
"record_cash_movement":
{ Args: { "p": Json }; Returns: Json
                           },
"record_pos_events":
{ Args: { "p": Json }; Returns: Json
                           },
"redeem_pairing_code":
{ Args: { "p_client_key": string,"p_code": string,"p_device_user_id": string }; Returns: Json
                           },
"register_heartbeat":
{ Args: { "p_app_version": string,"p_device_id": string,"p_failed": number,"p_oldest_pending": string,"p_pending": number,"p_register_id": string }; Returns: Json
                           },
"register_sync_status":
{ Args: { "p_org_id": string }; Returns: {
              "failed_count": number,"last_seen_at": string,"oldest_pending_at": string,"open_failures": number,"open_flags": number,"pending_count": number,"register_code": string,"register_id": string,"register_name": string,"stale": boolean,"store_id": string,"store_name": string
            }[]
                           },
"reorder_categories":
{ Args: { "p_ids": (string)[] }; Returns: undefined
                           },
"report_cashiers":
{ Args: { "p_from": string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"report_completeness":
{ Args: { "p_from"?: string,"p_org_id": string,"p_store_id"?: string,"p_to"?: string }; Returns: Json
                           },
"report_customers":
{ Args: { "p_from": string,"p_limit"?: number,"p_member_id"?: string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"report_dashboard":
{ Args: { "p_org_id": string,"p_store_id"?: string }; Returns: Json
                           },
"report_items":
{ Args: { "p_by"?: string,"p_from": string,"p_limit"?: number,"p_member_id"?: string,"p_org_id": string,"p_register_id"?: string,"p_sort"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"report_movements":
{ Args: { "p_from": string,"p_org_id": string,"p_page"?: number,"p_store_id"?: string,"p_to": string,"p_type"?: string }; Returns: Json
                           },
"report_payments":
{ Args: { "p_from": string,"p_member_id"?: string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"report_sales":
{ Args: { "p_from": string,"p_group"?: string,"p_member_id"?: string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"report_shifts":
{ Args: { "p_from": string,"p_member_id"?: string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"report_stock":
{ Args: { "p_days"?: number,"p_kind"?: string,"p_limit"?: number,"p_org_id": string,"p_store_id"?: string }; Returns: Json
                           },
"report_sync_failure":
{ Args: { "p_detail": string,"p_hint": string,"p_kind"?: string,"p_payload": Json }; Returns: undefined
                           },
"report_taxes":
{ Args: { "p_from": string,"p_member_id"?: string,"p_org_id": string,"p_register_id"?: string,"p_store_id"?: string,"p_to": string }; Returns: Json
                           },
"request_approval":
{ Args: { "p_amount": number,"p_approver_member_id": string,"p_binding"?: string,"p_kind": string,"p_pin": string,"p_store_id": string,"p_subject": string }; Returns: Json
                           },
"request_discount_approval":
{ Args: { "p_amount": number,"p_approver_member_id": string,"p_order_client_uuid": string,"p_pin": string,"p_store_id": string }; Returns: Json
                           },
"resend_invitation":
{ Args: { "p_id": string }; Returns: Json
                           },
"reset_my_pin_with_password":
{ Args: { "p_context"?: Json,"p_member_id": string,"p_org_id": string,"p_pin": string,"p_secret": string,"p_wrapped": Json }; Returns: string
                           },
"reset_staff_pin":
{ Args: { "p_member_id": string,"p_pin": string,"p_secret": string,"p_wrapped": Json }; Returns: string
                           },
"resolve_sync_item":
{ Args: { "p_id": string,"p_kind": string,"p_note": string }; Returns: undefined
                           },
"retry_sync_failure":
{ Args: { "p_client_uuid": string }; Returns: Json
                           },
"revoke_invitation":
{ Args: { "p_id": string }; Returns: undefined
                           },
"revoke_pairing_code":
{ Args: { "p_id": string }; Returns: undefined
                           },
"save_held_order":
{ Args: { "p_req": Json }; Returns: Json
                           },
"save_permissions":
{ Args: { "p_org_id": string,"p_roles": Json,"p_settings": Json }; Returns: undefined
                           },
"save_product":
{ Args: { "p_product": Json,"p_product_id": string,"p_variants": Json }; Returns: string
                           },
"schedule_downgrade":
{ Args: { "p_interval": Database["public"]['Enums']["billing_interval"],"p_org_id": string,"p_plan_code": string }; Returns: Json
                           },
"search_audit_log":
{ Args: { "p_action"?: string,"p_actor_id"?: string,"p_entity"?: string,"p_from"?: string,"p_org_id": string,"p_page"?: number,"p_to"?: string }; Returns: Json
                           },
"search_inventory":
{ Args: { "p_category_id"?: string,"p_limit"?: number,"p_offset"?: number,"p_query"?: string,"p_stock"?: string,"p_store_id": string }; Returns: {
              "barcode": string,"category_name_ar": string,"category_name_en": string,"low_stock_threshold": number,"on_hand": number,"product_id": string,"product_name_ar": string,"product_name_en": string,"sell_by": Database["public"]['Enums']["sell_by"],"sku": string,"stock_status": string,"total_count": number,"variant_id": string,"variant_name_ar": string,"variant_name_en": string
            }[]
                           },
"search_products":
{ Args: { "p_category_id"?: string,"p_limit"?: number,"p_offset"?: number,"p_query"?: string,"p_status"?: string,"p_stock"?: string,"p_store_id": string }; Returns: {
              "category_id": string,"category_name_ar": string,"category_name_en": string,"id": string,"image_path": string,"is_active": boolean,"name_ar": string,"name_en": string,"stock_status": string,"total_count": number,"variants": Json
            }[]
                           },
"set_my_pin":
{ Args: { "p_org_id": string,"p_pin": string,"p_secret": string,"p_wrapped": Json }; Returns: string
                           },
"set_register_print_settings":
{ Args: { "p_register_id": string,"p_settings": Json }; Returns: undefined
                           },
"set_staff_status":
{ Args: { "p_active": boolean,"p_member_id": string,"p_pin"?: string }; Returns: Json
                           },
"set_store_day_cutoff":
{ Args: { "p_hour": number,"p_store_id": string }; Returns: undefined
                           },
"shift_report":
{ Args: { "p_shift_id": string }; Returns: Json
                           },
"staff_list":
{ Args: { "p_org_id": string }; Returns: {
              "created_at": string,"deactivated_at": string,"email": string,"has_pin": boolean,"is_primary": boolean,"login": string,"member_id": string,"must_change": boolean,"name": string,"phone": string,"role": Database["public"]['Enums']["org_role"],"status": Database["public"]['Enums']["member_status"],"store_ids": (string)[],"user_id": string
            }[]
                           },
"start_payment":
{ Args: { "p_client_uuid": string,"p_interval": Database["public"]['Enums']["billing_interval"],"p_org_id": string,"p_plan_code": string,"p_provider"?: string }; Returns: Json
                           },
"store_devices":
{ Args: { "p_store_id": string }; Returns: {
              "failed_count": number,"last_seen_at": string,"member_id": string,"paired_at": string,"pending_count": number,"register_id": string,"register_name": string,"status": Database["public"]['Enums']["member_status"]
            }[]
                           },
"submit_payment_receipt":
{ Args: { "p_method": string,"p_payment_id": string,"p_receipt_path": string,"p_reference": string,"p_sha256": string,"p_user_id": string }; Returns: Json
                           },
"transfer_ownership":
{ Args: { "p_confirm_name": string,"p_member_id": string,"p_org_id": string,"p_pin": string }; Returns: Json
                           },
"unpair_device":
{ Args: { "p_force"?: boolean,"p_member_id": string }; Returns: Json
                           },
"update_held_order":
{ Args: { "p_action": string,"p_req": Json }; Returns: Json
                           },
"update_staff":
{ Args: { "p_member_id": string,"p_name": string,"p_phone": string,"p_pin"?: string,"p_role": Database["public"]['Enums']["org_role"],"p_store_ids": (string)[] }; Returns: Json
                           },
"variant_movements":
{ Args: { "p_before_seq"?: number,"p_limit"?: number,"p_store_id": string,"p_variant_id": string }; Returns: {
              "actor_name": string,"balance_after": number,"created_at": string,"id": string,"note": string,"order_id": string,"qty_delta": number,"reason_code": string,"return_id": string,"seq": number,"total_count": number,"type": Database["public"]['Enums']["movement_type"],"unit_cost": number
            }[]
                           }
          }
          Enums: {
            "billing_interval": "month"|"year","member_status": "active"|"disabled","movement_type": "opening"|"purchase"|"sale"|"return"|"adjustment"|"waste"|"transfer_in"|"transfer_out","order_status": "open"|"completed"|"voided","org_role": "owner"|"manager"|"cashier","payment_kind": "sale"|"refund","payment_method": "cash"|"card"|"instapay"|"wallet"|"other"|"exchange","payment_status": "completed"|"voided","permission_level": "allow"|"approve"|"deny","return_status": "completed"|"voided","sell_by": "unit"|"weight","shift_status": "open"|"closed","subscription_status": "trialing"|"active"|"past_due"|"restricted"|"canceled"
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "public": {
          Enums: {
            "billing_interval": ["month", "year"],"member_status": ["active", "disabled"],"movement_type": ["opening", "purchase", "sale", "return", "adjustment", "waste", "transfer_in", "transfer_out"],"order_status": ["open", "completed", "voided"],"org_role": ["owner", "manager", "cashier"],"payment_kind": ["sale", "refund"],"payment_method": ["cash", "card", "instapay", "wallet", "other", "exchange"],"payment_status": ["completed", "voided"],"permission_level": ["allow", "approve", "deny"],"return_status": ["completed", "voided"],"sell_by": ["unit", "weight"],"shift_status": ["open", "closed"],"subscription_status": ["trialing", "active", "past_due", "restricted", "canceled"]
          }
        }
} as const
